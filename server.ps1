param(
  [int]$Port = 0,
  [switch]$NoBrowser,
  [switch]$Lan
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$publicDir = Join-Path $root 'public'
$dataDir = Join-Path $root 'data'
$progressFile = Join-Path $dataDir 'progress.json'
$curriculumFile = Join-Path $dataDir 'curriculum.json'
$customFile = Join-Path $dataDir 'custom.json'
$maxProgressBytes = 300000
$maxCustomBytes = 800000
$maxDocxBytes = 15728640
$maxMessages = 20
$maxMessageChars = 2000

# Load .env (UTF-8). Existing environment variables take precedence.
$envFile = Join-Path $root '.env'
if (Test-Path -LiteralPath $envFile) {
  $lines = @(Get-Content -LiteralPath $envFile -Encoding UTF8)
  if ($lines.Count -gt 0) {
    $lines[0] = $lines[0].TrimStart([char]0xFEFF)
  }
  foreach ($line in $lines) {
    if ($line -match '^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$') {
      $name = $matches[1]
      $value = $matches[2].Trim().Trim([char]0x22).Trim([char]0x27)
      if ([string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($name))) {
        [Environment]::SetEnvironmentVariable($name, $value)
      }
    }
  }
}

if ($Port -le 0) {
  $envPort = [Environment]::GetEnvironmentVariable('PORT')
  if ($envPort -match '^\d+$') { $Port = [int]$envPort } else { $Port = 3000 }
}

$lanMode = $Lan -or ([Environment]::GetEnvironmentVariable('LAN') -eq '1')

$apiKey = [Environment]::GetEnvironmentVariable('OPENAI_API_KEY')
$baseUrl = [Environment]::GetEnvironmentVariable('OPENAI_BASE_URL')
if ([string]::IsNullOrEmpty($baseUrl)) { $baseUrl = 'https://api.openai.com/v1' }
$baseUrl = $baseUrl.TrimEnd('/')
$model = [Environment]::GetEnvironmentVariable('MODEL')
if ([string]::IsNullOrEmpty($model)) { $model = 'gpt-4o-mini' }

$promptFile = Join-Path $root 'prompt.txt'
$systemPrompt = ''
if (Test-Path -LiteralPath $promptFile) {
  $systemPrompt = (Get-Content -LiteralPath $promptFile -Raw -Encoding UTF8).Trim()
}
if ([string]::IsNullOrEmpty($systemPrompt)) {
  $systemPrompt = 'You are a friendly English speaking partner for a Chinese learner. Reply in simple English, give a short Chinese translation of the reply, one short Chinese feedback sentence, and output only JSON: {"reply":"","translation":"","feedback":"","suggestion":""}'
}

function Send-Json {
  param([System.Net.HttpListenerContext]$Ctx, [int]$Status, [hashtable]$Payload)
  $Ctx.Response.StatusCode = $Status
  $Ctx.Response.ContentType = 'application/json; charset=utf-8'
  $json = $Payload | ConvertTo-Json -Depth 8 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $Ctx.Response.ContentLength64 = $bytes.Length
  $Ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Send-File {
  param([System.Net.HttpListenerContext]$Ctx, [string]$UrlPath)

  $relative = 'index.html'
  if ($UrlPath -ne '/') { $relative = $UrlPath.TrimStart('/') }
  try {
    $relative = [Uri]::UnescapeDataString($relative)
  } catch {
    Send-Json $Ctx 400 @{ message = 'Bad request path.' }
    return
  }
  $relative = $relative.Replace('/', [IO.Path]::DirectorySeparatorChar)
  $full = [IO.Path]::GetFullPath((Join-Path $publicDir $relative))
  $publicFull = [IO.Path]::GetFullPath($publicDir)

  if (-not $full.StartsWith($publicFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    Send-Json $Ctx 403 @{ message = 'Forbidden' }
    return
  }
  if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
    Send-Json $Ctx 404 @{ message = 'Not found' }
    return
  }

  $types = @{
    '.html' = 'text/html; charset=utf-8'
    '.css'  = 'text/css; charset=utf-8'
    '.js'   = 'text/javascript; charset=utf-8'
    '.svg'  = 'image/svg+xml'
    '.png'  = 'image/png'
    '.ico'  = 'image/x-icon'
    '.json' = 'application/json; charset=utf-8'
  }
  $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
  $bytes = [IO.File]::ReadAllBytes($full)
  $Ctx.Response.StatusCode = 200
  if ($types.ContainsKey($ext)) {
    $Ctx.Response.ContentType = $types[$ext]
  } else {
    $Ctx.Response.ContentType = 'application/octet-stream'
  }
  $Ctx.Response.ContentLength64 = $bytes.Length
  $Ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Read-JsonBody {
  param([System.Net.HttpListenerRequest]$Request)
  $reader = New-Object IO.StreamReader($Request.InputStream, [Text.Encoding]::UTF8)
  try {
    $raw = $reader.ReadToEnd()
  } finally {
    $reader.Close()
  }
  if ([string]::IsNullOrWhiteSpace($raw)) { return @{} }
  try {
    return ($raw | ConvertFrom-Json)
  } catch {
    return @{}
  }
}

function Send-Utf8JsonFile {
  param([System.Net.HttpListenerContext]$Ctx, [string]$Path, [hashtable]$Fallback)
  if (Test-Path -LiteralPath $Path -PathType Leaf) {
    $text = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    $bytes = [Text.Encoding]::UTF8.GetBytes($text)
    $Ctx.Response.StatusCode = 200
    $Ctx.Response.ContentType = 'application/json; charset=utf-8'
    $Ctx.Response.ContentLength64 = $bytes.Length
    $Ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    return
  }
  if ($null -ne $Fallback) {
    Send-Json $Ctx 200 $Fallback
    return
  }
  Send-Json $Ctx 404 @{ message = 'Not found' }
}

function Save-Progress {
  param([System.Net.HttpListenerContext]$Ctx)
  $body = Read-JsonBody $Ctx.Request
  if (-not ($body -is [System.Management.Automation.PSCustomObject])) {
    Send-Json $Ctx 400 @{ message = 'Invalid progress JSON.' }
    return
  }
  if (-not ($body.PSObject.Properties.Name -contains 'phrases')) {
    Send-Json $Ctx 400 @{ message = 'Missing phrases field.' }
    return
  }
  $json = $body | ConvertTo-Json -Depth 16 -Compress
  if ($json.Length -gt $maxProgressBytes) {
    Send-Json $Ctx 413 @{ message = 'Progress data too large.' }
    return
  }
  if (-not (Test-Path -LiteralPath $dataDir -PathType Container)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  }
  # Atomic replace so a crash mid-write cannot corrupt saved progress.
  $tmp = $progressFile + '.tmp'
  [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $progressFile -Force
  Send-Json $Ctx 200 @{ ok = $true }
}

function Parse-ModelOutput {
  param([string]$Content)
  $text = $Content.Trim()
  if (-not $text) {
    return @{ reply = 'Sorry, could you say that again?'; translation = ''; feedback = ''; suggestion = '' }
  }
  $candidate = $text
  $fenceMatch = [regex]::Match($text, '(?s)```(?:json)?\s*(.*?)```')
  if ($fenceMatch.Success) {
    $candidate = $fenceMatch.Groups[1].Value.Trim()
  } else {
    $jsonMatch = [regex]::Match($text, '(?s)\{.*\}')
    if ($jsonMatch.Success) { $candidate = $jsonMatch.Value.Trim() }
  }
  try {
    $obj = $candidate | ConvertFrom-Json
    if ($obj -is [System.Management.Automation.PSCustomObject]) {
      $reply = $text
      if ($obj.reply -is [string] -and $obj.reply.Trim()) { $reply = $obj.reply.Trim() }
      $translation = ''
      if ($obj.translation -is [string]) { $translation = $obj.translation.Trim() }
      $feedback = ''
      if ($obj.feedback -is [string]) { $feedback = $obj.feedback.Trim() }
      $suggestion = ''
      if ($obj.suggestion -is [string]) { $suggestion = $obj.suggestion.Trim() }
      return @{ reply = $reply; translation = $translation; feedback = $feedback; suggestion = $suggestion }
    }
  } catch {
    # Model did not return valid JSON; fall back to plain text reply.
  }
  return @{ reply = $text; translation = ''; feedback = ''; suggestion = '' }
}

function Get-ErrorDetail {
  param($ErrorRecord)
  try {
    $ex = $ErrorRecord.Exception
    if ($ex.Response -and $ex.Response.GetResponseStream) {
      $reader = New-Object IO.StreamReader($ex.Response.GetResponseStream())
      $text = $reader.ReadToEnd()
      $reader.Close()
      if ($text) { return $text.Substring(0, [Math]::Min(300, $text.Length)) }
    }
  } catch { }
  return $ErrorRecord.Exception.Message
}

function Invoke-LlmRaw {
  param([array]$Messages, [double]$Temperature = 0.4)
  $payload = @{
    model = $model
    temperature = $Temperature
    messages = $Messages
  } | ConvertTo-Json -Depth 10 -Compress

  # Read the response as raw bytes and decode UTF-8 ourselves: Windows PowerShell
  # 5.1's Invoke-RestMethod decodes as Latin-1 when the API omits charset in
  # Content-Type (DeepSeek does), which turns Chinese feedback into mojibake.
  $request = [Net.WebRequest]::Create("$baseUrl/chat/completions")
  $request.Method = 'POST'
  $request.ContentType = 'application/json; charset=utf-8'
  $request.Headers.Add('Authorization', "Bearer $apiKey")
  $request.Timeout = 30000
  $request.ReadWriteTimeout = 120000
  $requestBytes = [Text.Encoding]::UTF8.GetBytes($payload)
  $request.ContentLength = $requestBytes.Length
  $requestStream = $request.GetRequestStream()
  $requestStream.Write($requestBytes, 0, $requestBytes.Length)
  $requestStream.Close()
  $webResponse = $request.GetResponse()
  try {
    $responseReader = New-Object IO.StreamReader($webResponse.GetResponseStream(), [Text.Encoding]::UTF8)
    $jsonText = $responseReader.ReadToEnd()
    $responseReader.Close()
  } finally {
    $webResponse.Close()
  }
  $response = $jsonText | ConvertFrom-Json
  $content = $null
  $choices = @($response.choices)
  if ($choices.Count -gt 0 -and $choices[0].message) {
    $content = [string]$choices[0].message.content
  }
  if ([string]::IsNullOrWhiteSpace($content)) {
    throw 'The model returned an empty response.'
  }
  return $content
}

function Invoke-Chat {
  param([System.Net.HttpListenerContext]$Ctx)

  if ([string]::IsNullOrEmpty($apiKey)) {
    Send-Json $Ctx 500 @{
      code = 'NO_API_KEY'
      message = 'Missing OPENAI_API_KEY. Copy .env.example to .env, fill in the key, then restart the server.'
    }
    return
  }

  $body = Read-JsonBody $Ctx.Request
  if ($null -eq $body) { $body = @{} }

  $messages = @()
  foreach ($m in @($body.messages)) {
    if ($null -eq $m) { continue }
    $role = [string]$m.role
    if ($role -ne 'user' -and $role -ne 'assistant') { continue }
    $content = [string]$m.content
    if ([string]::IsNullOrWhiteSpace($content)) { continue }
    if ($content.Length -gt $maxMessageChars) { $content = $content.Substring(0, $maxMessageChars) }
    $messages += @{ role = $role; content = $content }
  }
  if ($messages.Count -gt $maxMessages) {
    $start = $messages.Count - $maxMessages
    $messages = @($messages[$start..($messages.Count - 1)])
  }
  if ($messages.Count -eq 0) {
    Send-Json $Ctx 400 @{ message = 'No valid messages in request.' }
    return
  }

  $allMessages = @(@{ role = 'system'; content = $systemPrompt }) + $messages
  try {
    $content = Invoke-LlmRaw -Messages $allMessages -Temperature 0.7
  } catch {
    $detail = Get-ErrorDetail $_
    Send-Json $Ctx 502 @{ code = 'UPSTREAM'; message = "LLM request failed: $detail" }
    return
  }

  Send-Json $Ctx 200 (Parse-ModelOutput $content)
}

function Receive-RawBody {
  param([System.Net.HttpListenerRequest]$Request, [int]$MaxBytes)
  if ($Request.ContentLength64 -gt $MaxBytes) {
    throw 'BODY_TOO_LARGE'
  }
  $ms = New-Object IO.MemoryStream
  $buffer = New-Object byte[] 65536
  try {
    while ($true) {
      $read = $Request.InputStream.Read($buffer, 0, $buffer.Length)
      if ($read -le 0) { break }
      $ms.Write($buffer, 0, $read)
      if ($ms.Length -gt $MaxBytes) { throw 'BODY_TOO_LARGE' }
    }
    return $ms.ToArray()
  } finally {
    $ms.Dispose()
  }
}

function Import-Docx {
  param([System.Net.HttpListenerContext]$Ctx)
  try {
    $bytes = Receive-RawBody $Ctx.Request $maxDocxBytes
  } catch {
    Send-Json $Ctx 413 @{ message = 'File too large (max 15 MB).' }
    return
  }
  if ($null -eq $bytes -or $bytes.Length -lt 4) {
    Send-Json $Ctx 400 @{ message = 'Empty file.' }
    return
  }

  $xml = $null
  $tmp = Join-Path $env:TEMP ('docx-' + [Guid]::NewGuid().ToString('N') + '.zip')
  try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    [IO.File]::WriteAllBytes($tmp, $bytes)
    $zip = [IO.Compression.ZipFile]::OpenRead($tmp)
    try {
      $entry = $zip.GetEntry('word/document.xml')
      if ($null -eq $entry) {
        $entry = $zip.Entries | Where-Object { $_.FullName.Replace('\', '/') -eq 'word/document.xml' } | Select-Object -First 1
      }
      if ($null -eq $entry) {
        Send-Json $Ctx 400 @{ message = 'Not a valid .docx file.' }
        return
      }
      $reader = New-Object IO.StreamReader($entry.Open(), [Text.Encoding]::UTF8)
      try {
        $xml = $reader.ReadToEnd()
      } finally {
        $reader.Close()
      }
    } finally {
      $zip.Dispose()
    }
  } catch {
    Send-Json $Ctx 400 @{ message = 'Cannot read this .docx file.' }
    return
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }

  $text = $xml -replace '<w:tab[^>]*/>', "`t"
  $text = $text -replace '<w:br[^>]*/>', "`n"
  $text = $text -replace '</w:p>', "`n"
  $text = [regex]::Replace($text, '<[^>]+>', '')
  $text = [Net.WebUtility]::HtmlDecode($text)
  $text = [regex]::Replace($text, "[ \t]+\r?\n", "`n")
  $text = [regex]::Replace($text, "\n{3,}", "`n`n")
  $text = $text.Trim()
  if ([string]::IsNullOrWhiteSpace($text)) {
    Send-Json $Ctx 422 @{ message = 'No text found in this document.' }
    return
  }
  Send-Json $Ctx 200 @{ ok = $true; text = $text }
}

function Save-Custom {
  param([System.Net.HttpListenerContext]$Ctx)
  $body = Read-JsonBody $Ctx.Request
  if (-not ($body -is [System.Management.Automation.PSCustomObject])) {
    Send-Json $Ctx 400 @{ message = 'Invalid JSON.' }
    return
  }
  if (-not ($body.PSObject.Properties.Name -contains 'phrases')) {
    Send-Json $Ctx 400 @{ message = 'Missing phrases field.' }
    return
  }
  $phrases = @($body.phrases)
  foreach ($p in $phrases) {
    if ($null -eq $p) { continue }
    $id = [string]$p.id
    $en = [string]$p.en
    if ([string]::IsNullOrWhiteSpace($id) -or [string]::IsNullOrWhiteSpace($en)) {
      Send-Json $Ctx 400 @{ message = 'Every phrase needs id and en.' }
      return
    }
  }
  $json = $body | ConvertTo-Json -Depth 12 -Compress
  if ($json.Length -gt $maxCustomBytes) {
    Send-Json $Ctx 413 @{ message = 'Custom phrase data too large.' }
    return
  }
  if (-not (Test-Path -LiteralPath $dataDir -PathType Container)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  }
  $tmp = $customFile + '.tmp'
  [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $customFile -Force
  Send-Json $Ctx 200 @{ ok = $true }
}

$analyzePrompt = @'
You are an English-learning card generator for a Chinese learner who can read English but struggles to speak.
Input: a JSON array of English sentences.
Output: ONLY a JSON array, same order, one object per sentence:
{"en":"<original sentence, unchanged>","zh":"<natural Chinese translation>","scene":"<4-10 Chinese characters, scenario label>","knowledge":[{"type":"grammar"|"collocation"|"usage","title":"<short Chinese title>","explain":"<1-2 short beginner-friendly Chinese sentences>","example":"<one short simple English example sentence using the pattern, max 15 words, different from the original>"}]}
Rules: 1 to 3 knowledge items per sentence; focus on grammar patterns, fixed collocations and usage notes useful to a Chinese speaker; every knowledge item must include its own example sentence; no markdown, no code fences, no extra text.
'@

$coachPrompt = @'
You are a supportive English speaking coach for a Chinese beginner who has just studied a model sentence.
Input JSON: {"target":"<model sentence>","said":"<sentence the learner said>","points":["<pattern names>"]}
Judge whether the learner used the target grammar pattern or a close paraphrase of the target meaning in their own sentence (different words are fine).
Output ONLY one JSON object, no markdown, no code fences:
{"used":true|false,"feedback":"<1-2 short, friendly Chinese sentences of concrete feedback>","sample":"<one simple natural English sentence the learner could use next time>"}
Rules: feedback must be in Chinese and under 60 Chinese characters; sample must be simple English under 15 words; if said is off-topic, too short or unclear, used=false and encourage a retry.
'@

function Analyze-Sentences {
  param([System.Net.HttpListenerContext]$Ctx)

  if ([string]::IsNullOrEmpty($apiKey)) {
    Send-Json $Ctx 500 @{
      code = 'NO_API_KEY'
      message = 'Missing OPENAI_API_KEY. Copy .env.example to .env, fill in the key, then restart the server.'
    }
    return
  }

  $body = Read-JsonBody $Ctx.Request
  $inputs = @()
  foreach ($s in @($body.sentences)) {
    if ($null -eq $s) { continue }
    $en = [string]$s.en
    if ([string]::IsNullOrWhiteSpace($en)) { continue }
    if ($en.Length -gt 400) { $en = $en.Substring(0, 400) }
    $inputs += @{ en = $en.Trim() }
  }
  if ($inputs.Count -eq 0) {
    Send-Json $Ctx 400 @{ message = 'No sentences in request.' }
    return
  }
  if ($inputs.Count -gt 10) {
    Send-Json $Ctx 400 @{ message = 'Too many sentences (max 10 per call).' }
    return
  }

  $userContent = ConvertTo-Json -InputObject @($inputs) -Depth 6 -Compress
  $messages = @(
    @{ role = 'system'; content = $analyzePrompt },
    @{ role = 'user'; content = $userContent }
  )
  try {
    $content = Invoke-LlmRaw -Messages $messages -Temperature 0.3
  } catch {
    $detail = Get-ErrorDetail $_
    Send-Json $Ctx 502 @{ code = 'UPSTREAM'; message = "LLM request failed: $detail" }
    return
  }

  $candidate = $content.Trim()
  $fenceMatch = [regex]::Match($candidate, '(?s)```(?:json)?\s*(.*?)```')
  if ($fenceMatch.Success) {
    $candidate = $fenceMatch.Groups[1].Value.Trim()
  } else {
    $start = $candidate.IndexOf('[')
    $end = $candidate.LastIndexOf(']')
    if ($start -ge 0 -and $end -gt $start) {
      $candidate = $candidate.Substring($start, $end - $start + 1)
    }
  }

  $parsed = $null
  try {
    $parsed = $candidate | ConvertFrom-Json
  } catch {
    Send-Json $Ctx 502 @{ message = 'The model did not return a valid JSON array. Please retry.' }
    return
  }

  $items = @()
  $index = 0
  foreach ($obj in @($parsed)) {
    if ($null -eq $obj) { continue }
    $en = [string]$obj.en
    if ([string]::IsNullOrWhiteSpace($en)) {
      if ($index -lt $inputs.Count) { $en = [string]$inputs[$index].en }
    }
    $zh = ''
    if ($obj.zh -is [string]) { $zh = $obj.zh.Trim() }
    $scene = ''
    if ($obj.scene -is [string]) { $scene = $obj.scene.Trim() }
    $knowledge = @()
    foreach ($k in @($obj.knowledge)) {
      if ($null -eq $k) { continue }
      $kType = [string]$k.type
      if ($kType -ne 'grammar' -and $kType -ne 'collocation' -and $kType -ne 'usage') { $kType = 'usage' }
      $kTitle = ''
      if ($k.title -is [string]) { $kTitle = $k.title.Trim() }
      $kExplain = ''
      if ($k.explain -is [string]) { $kExplain = $k.explain.Trim() }
      if ([string]::IsNullOrWhiteSpace($kTitle) -and [string]::IsNullOrWhiteSpace($kExplain)) { continue }
      $kExample = ''
      if ($k.example -is [string]) { $kExample = $k.example.Trim() }
      if ($kExample.Length -gt 200) { $kExample = $kExample.Substring(0, 200) }
      $kItem = @{ type = $kType; title = $kTitle; explain = $kExplain }
      if (-not [string]::IsNullOrWhiteSpace($kExample)) { $kItem['example'] = $kExample }
      $knowledge += $kItem
      if ($knowledge.Count -ge 3) { break }
    }
    $items += @{ en = $en.Trim(); zh = $zh; scene = $scene; knowledge = $knowledge }
    $index += 1
  }

  if ($items.Count -eq 0) {
    Send-Json $Ctx 502 @{ message = 'The model returned no usable cards. Please retry.' }
    return
  }
  Send-Json $Ctx 200 @{ items = $items }
}

function Coach-Output {
  param([System.Net.HttpListenerContext]$Ctx)

  if ([string]::IsNullOrEmpty($apiKey)) {
    Send-Json $Ctx 500 @{
      code = 'NO_API_KEY'
      message = 'Missing OPENAI_API_KEY. Copy .env.example to .env, fill in the key, then restart the server.'
    }
    return
  }

  $body = Read-JsonBody $Ctx.Request
  $target = [string]$body.target
  $said = [string]$body.said
  if ([string]::IsNullOrWhiteSpace($target) -or [string]::IsNullOrWhiteSpace($said)) {
    Send-Json $Ctx 400 @{ message = 'Both target and said are required.' }
    return
  }
  if ($target.Length -gt 300) { $target = $target.Substring(0, 300) }
  if ($said.Length -gt 300) { $said = $said.Substring(0, 300) }
  $points = @()
  foreach ($p in @($body.points)) {
    $t = [string]$p
    if ([string]::IsNullOrWhiteSpace($t)) { continue }
    if ($t.Length -gt 60) { $t = $t.Substring(0, 60) }
    $points += $t
    if ($points.Count -ge 3) { break }
  }

  $payload = @{ target = $target.Trim(); said = $said.Trim(); points = $points }
  $userContent = ConvertTo-Json -InputObject $payload -Depth 5 -Compress
  $messages = @(
    @{ role = 'system'; content = $coachPrompt },
    @{ role = 'user'; content = $userContent }
  )
  try {
    $content = Invoke-LlmRaw -Messages $messages -Temperature 0.3
  } catch {
    $detail = Get-ErrorDetail $_
    Send-Json $Ctx 502 @{ code = 'UPSTREAM'; message = "LLM request failed: $detail" }
    return
  }

  $candidate = $content.Trim()
  $fenceMatch = [regex]::Match($candidate, '(?s)```(?:json)?\s*(.*?)```')
  if ($fenceMatch.Success) {
    $candidate = $fenceMatch.Groups[1].Value.Trim()
  } else {
    $start = $candidate.IndexOf('{')
    $end = $candidate.LastIndexOf('}')
    if ($start -ge 0 -and $end -gt $start) {
      $candidate = $candidate.Substring($start, $end - $start + 1)
    }
  }
  $obj = $null
  try {
    $obj = $candidate | ConvertFrom-Json
  } catch {
    Send-Json $Ctx 502 @{ message = 'The model did not return valid JSON. Please retry.' }
    return
  }
  $used = $false
  if ($obj.used -is [bool]) {
    $used = $obj.used
  } elseif ([string]$obj.used -eq 'true') {
    $used = $true
  }
  $feedback = ''
  if ($obj.feedback -is [string]) { $feedback = $obj.feedback.Trim() }
  $sample = ''
  if ($obj.sample -is [string]) { $sample = $obj.sample.Trim() }
  Send-Json $Ctx 200 @{ used = $used; feedback = $feedback; sample = $sample }
}

$script:DictCache = @{}

function ConvertTo-PlainText {
  param([string]$Html)
  if ([string]::IsNullOrEmpty($Html)) { return '' }
  $s = $Html -replace '(?is)<script.*?</script>', ' '
  $s = $s -replace '(?is)<style.*?</style>', ' '
  $s = $s -replace '(?s)<[^>]+>', ''
  $s = [Net.WebUtility]::HtmlDecode($s)
  $s = $s -replace ([string][char]0x00A0), ' '
  $s = $s -replace '\s+', ' '
  return $s.Trim()
}

function Get-SpanInner {
  param([string]$Html, [int]$StartIndex)
  $openEnd = $Html.IndexOf('>', $StartIndex)
  if ($openEnd -lt 0) { return '' }
  $depth = 1
  $scan = $openEnd + 1
  while ($scan -lt $Html.Length) {
    $nextOpen = $Html.IndexOf('<span', $scan, [StringComparison]::OrdinalIgnoreCase)
    $nextClose = $Html.IndexOf('</span>', $scan, [StringComparison]::OrdinalIgnoreCase)
    if ($nextClose -lt 0) { break }
    if ($nextOpen -ge 0 -and $nextOpen -lt $nextClose) {
      $tagEnd = $Html.IndexOf('>', $nextOpen)
      if ($tagEnd -lt 0) { break }
      $depth++
      $scan = $tagEnd + 1
    } else {
      $depth--
      if ($depth -eq 0) {
        return $Html.Substring($openEnd + 1, $nextClose - $openEnd - 1)
      }
      $scan = $nextClose + 7
    }
  }
  return ''
}

function Invoke-DictFetch {
  param([string]$Url, [string]$Lang)
  $ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  $headers = @{
    'Accept' = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
    'Accept-Language' = $Lang
    'Sec-Fetch-Dest' = 'document'
    'Sec-Fetch-Mode' = 'navigate'
    'Sec-Fetch-Site' = 'none'
    'Sec-Fetch-User' = '?1'
    'Upgrade-Insecure-Requests' = '1'
  }
  $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -Headers $headers -UserAgent $ua -TimeoutSec 15
  return [string]$resp.Content
}

function Get-BingDictionary {
  param([string]$Word)
  $result = @{ id = 'bing'; ok = $false; word = ''; phonetic = ''; pos = ''; quick = @(); defs = @(); examples = @() }
  $url = 'https://cn.bing.com/dict/search?q=' + [Uri]::EscapeDataString($Word)
  $html = Invoke-DictFetch -Url $url -Lang 'zh-CN,zh;q=0.9,en;q=0.8'
  if ([string]::IsNullOrWhiteSpace($html)) { return $result }

  $headIdx = $html.IndexOf('id="headword"', [StringComparison]::OrdinalIgnoreCase)
  if ($headIdx -lt 0) { return $result }
  $headText = $html.Substring($headIdx, [Math]::Min(1200, $html.Length - $headIdx))
  $headMatch = [regex]::Match($headText, '(?is)<h1[^>]*>(.*?)</h1>')
  if (-not $headMatch.Success) { return $result }
  $result.word = ConvertTo-PlainText $headMatch.Groups[1].Value
  if ([string]::IsNullOrWhiteSpace($result.word)) { return $result }

  $phons = @()
  $phonMatches = [regex]::Matches($html, '(?is)<div class="[^"]*\bhd_pr(?:US)?\b[^"]*"[^>]*>(.*?)</div>')
  foreach ($m in $phonMatches) {
    $t = ConvertTo-PlainText $m.Groups[1].Value
    if (-not [string]::IsNullOrWhiteSpace($t) -and $phons -notcontains $t) { $phons += $t }
    if ($phons.Count -ge 2) { break }
  }
  $result.phonetic = ($phons -join '  ')

  $ulStart = $html.IndexOf('<ul>', $headIdx, [StringComparison]::OrdinalIgnoreCase)
  if ($ulStart -ge 0) {
    $ulEnd = $html.IndexOf('</ul>', $ulStart, [StringComparison]::OrdinalIgnoreCase)
    if ($ulEnd -gt $ulStart) {
      $quickHtml = $html.Substring($ulStart, $ulEnd - $ulStart)
      $quickMatches = [regex]::Matches($quickHtml, '(?is)<li>\s*<span class="[^"]*\bpos\b[^"]*"[^>]*>(.*?)</span>\s*<span class="[^"]*\bdef\b[^"]*"[^>]*>(.*?)</span>\s*</li>')
      foreach ($m in $quickMatches) {
        $p = ConvertTo-PlainText $m.Groups[1].Value
        $t = ConvertTo-PlainText $m.Groups[2].Value
        if ([string]::IsNullOrWhiteSpace($t)) { continue }
        $result.quick += @{ pos = $p; text = $t }
        if ($result.quick.Count -ge 3) { break }
      }
    }
  }
  if ($result.quick.Count -gt 0) { $result.pos = [string]$result.quick[0].pos }

  $defMatches = [regex]::Matches($html, '(?is)<div class="[^"]*\bdef_pa\b[^"]*"[^>]*>(.*?)</div>')
  foreach ($m in $defMatches) {
    $block = $m.Groups[1].Value
    $zh = ''
    $en = ''
    $valIdx = $block.IndexOf('<span class="val b_regtxt">', [StringComparison]::OrdinalIgnoreCase)
    if ($valIdx -ge 0) {
      $zh = ConvertTo-PlainText $block.Substring(0, $valIdx)
      $enHtml = $block.Substring($valIdx)
      $enHtml = $enHtml -replace '(?is)^<span class="[^"]*\bval\b[^"]*"[^>]*>', ''
      $enHtml = $enHtml -replace '(?is)</span>\s*$', ''
      $en = ConvertTo-PlainText $enHtml
    } else {
      $zh = ConvertTo-PlainText $block
    }
    if ([string]::IsNullOrWhiteSpace($zh) -and [string]::IsNullOrWhiteSpace($en)) { continue }
    $result.defs += @{ zh = $zh; en = $en }
    if ($result.defs.Count -ge 3) { break }
  }

  $enEx = [regex]::Matches($html, '(?is)<div class="[^"]*\bval_ex\b[^"]*"[^>]*>(.*?)</div>')
  $zhEx = [regex]::Matches($html, '(?is)<div class="[^"]*\bbil_ex\b[^"]*"[^>]*>(.*?)</div>')
  $exCount = [Math]::Min(2, $enEx.Count)
  for ($i = 0; $i -lt $exCount; $i++) {
    $en = ConvertTo-PlainText $enEx[$i].Groups[1].Value
    $zh = ''
    if ($i -lt $zhEx.Count) { $zh = ConvertTo-PlainText $zhEx[$i].Groups[1].Value }
    if ([string]::IsNullOrWhiteSpace($en)) { continue }
    $result.examples += @{ en = $en; zh = $zh }
  }

  $result.ok = ($result.quick.Count -gt 0 -or $result.defs.Count -gt 0 -or $result.examples.Count -gt 0)
  return $result
}

function Get-OxfordDictionary {
  param([string]$Word)
  $result = @{ id = 'oxford'; ok = $false; word = ''; phonetic = ''; pos = ''; defs = @(); examples = @() }
  $url = 'https://www.oxfordlearnersdictionaries.com/definition/english/' + [Uri]::EscapeDataString($Word)
  $html = Invoke-DictFetch -Url $url -Lang 'en-US,en;q=0.9'
  if ([string]::IsNullOrWhiteSpace($html)) { return $result }

  $headMatch = [regex]::Match($html, '(?is)<h1 class="[^"]*\bheadword\b[^"]*"[^>]*>(.*?)</h1>')
  if (-not $headMatch.Success) { return $result }
  $result.word = ConvertTo-PlainText $headMatch.Groups[1].Value
  if ([string]::IsNullOrWhiteSpace($result.word)) { return $result }

  $posMatch = [regex]::Match($html, '(?is)<span class="[^"]*\bpos\b[^"]*"[^>]*>')
  if ($posMatch.Success) {
    $posInner = Get-SpanInner -Html $html -StartIndex $posMatch.Index
    $result.pos = ConvertTo-PlainText $posInner
  }

  $phons = @()
  $phonMatches = [regex]::Matches($html, '(?is)<span class="[^"]*\bphon\b[^"]*"[^>]*>(.*?)</span>')
  foreach ($m in $phonMatches) {
    $t = ConvertTo-PlainText $m.Groups[1].Value
    if (-not [string]::IsNullOrWhiteSpace($t) -and $phons -notcontains $t) { $phons += $t }
    if ($phons.Count -ge 2) { break }
  }
  $result.phonetic = ($phons -join '  ')

  $senseMatches = [regex]::Matches($html, '(?is)<li class="[^"]*\bsense\b[^"]*"[^>]*>')
  $examplesSeen = @{}
  for ($i = 0; $i -lt $senseMatches.Count; $i++) {
    if ($result.defs.Count -ge 3 -and $result.examples.Count -ge 3) { break }
    $start = $senseMatches[$i].Index
    $end = $html.Length
    if ($i + 1 -lt $senseMatches.Count) { $end = $senseMatches[$i + 1].Index }
    $region = $html.Substring($start, $end - $start)

    if ($result.defs.Count -lt 3) {
      $defStart = [regex]::Match($region, '(?is)<span class="[^"]*\bdef\b[^"]*"[^>]*>')
      if ($defStart.Success) {
        $inner = Get-SpanInner -Html $region -StartIndex $defStart.Index
        $defText = ConvertTo-PlainText $inner
        if (-not [string]::IsNullOrWhiteSpace($defText)) {
          $result.defs += @{ en = $defText }
        }
      }
    }

    if ($result.examples.Count -lt 3) {
      $exUl = [regex]::Match($region, '(?is)<ul class="[^"]*\bexamples\b[^"]*"[^>]*>(.*?)</ul>')
      if ($exUl.Success) {
        $exSpans = [regex]::Matches($exUl.Groups[1].Value, '(?is)<span class="[^"]*\bx\b[^"]*"[^>]*>')
        foreach ($m in $exSpans) {
          $inner = Get-SpanInner -Html $exUl.Groups[1].Value -StartIndex $m.Index
          $t = ConvertTo-PlainText $inner
          if ([string]::IsNullOrWhiteSpace($t)) { continue }
          if (-not $examplesSeen.ContainsKey($t)) {
            $examplesSeen[$t] = $true
            $result.examples += @{ en = $t; zh = '' }
          }
          if ($result.examples.Count -ge 3) { break }
        }
      }
    }
  }

  $result.ok = ($result.defs.Count -gt 0 -or $result.examples.Count -gt 0)
  return $result
}

function Get-DictionaryPayload {
  param([string]$Word)
  $key = $Word.ToLowerInvariant()
  $now = [DateTime]::UtcNow
  if ($script:DictCache.ContainsKey($key)) {
    $entry = $script:DictCache[$key]
    if (($now - $entry.at).TotalMinutes -lt [int]$entry.ttl) {
      return $entry.data
    }
    $script:DictCache.Remove($key)
  }

  $sources = @()
  try {
    $sources += Get-BingDictionary $key
  } catch {
    $sources += @{ id = 'bing'; ok = $false; error = 'unavailable' }
  }
  try {
    $sources += Get-OxfordDictionary $key
  } catch {
    $sources += @{ id = 'oxford'; ok = $false; error = 'unavailable' }
  }

  $payload = @{ word = $key; sources = $sources }
  $okCount = @($sources | Where-Object { $_.ok }).Count
  if ($okCount -gt 0) {
    if ($script:DictCache.Count -ge 80) { $script:DictCache.Clear() }
    $ttl = 10
    if ($okCount -eq $sources.Count) { $ttl = 360 }
    $script:DictCache[$key] = @{ at = $now; ttl = $ttl; data = $payload }
  }
  return $payload
}

function Send-Dictionary {
  param([System.Net.HttpListenerContext]$Ctx)
  $word = [string]$Ctx.Request.QueryString['word']
  $word = $word.Trim()
  if ($word -notmatch '^[A-Za-z][A-Za-z''-]{0,47}$') {
    Send-Json $Ctx 400 @{ message = 'Invalid word.' }
    return
  }
  Send-Json $Ctx 200 (Get-DictionaryPayload $word)
}

function Handle-Request {
  param([System.Net.HttpListenerContext]$Ctx)  $request = $Ctx.Request
  if ($request.Url.AbsolutePath -eq '/api/progress') {
    if ($request.HttpMethod -eq 'GET') {
      Send-Utf8JsonFile $Ctx $progressFile @{
        version = 1
        updatedAt = $null
        phrases = @{}
        days = @{}
        settings = @{ dailyNew = 5 }
      }
      return
    }
    if ($request.HttpMethod -eq 'POST') {
      Save-Progress $Ctx
      return
    }
  }
  if ($request.HttpMethod -eq 'GET' -and $request.Url.AbsolutePath -eq '/api/curriculum') {
    Send-Utf8JsonFile $Ctx $curriculumFile $null
    return
  }
  if ($request.Url.AbsolutePath -eq '/api/custom') {
    if ($request.HttpMethod -eq 'GET') {
      Send-Utf8JsonFile $Ctx $customFile @{ version = 1; updatedAt = $null; phrases = @() }
      return
    }
    if ($request.HttpMethod -eq 'POST') {
      Save-Custom $Ctx
      return
    }
  }
  if ($request.HttpMethod -eq 'POST' -and $request.Url.AbsolutePath -eq '/api/import-docx') {
    Import-Docx $Ctx
    return
  }
  if ($request.HttpMethod -eq 'POST' -and $request.Url.AbsolutePath -eq '/api/analyze') {
    Analyze-Sentences $Ctx
    return
  }
  if ($request.HttpMethod -eq 'POST' -and $request.Url.AbsolutePath -eq '/api/coach') {
    Coach-Output $Ctx
    return
  }
  if ($request.HttpMethod -eq 'POST' -and $request.Url.AbsolutePath -eq '/api/chat') {
    Invoke-Chat $Ctx
    return
  }
  if ($request.HttpMethod -eq 'GET' -and $request.Url.AbsolutePath -eq '/api/dict') {
    Send-Dictionary $Ctx
    return
  }
  if ($request.HttpMethod -eq 'GET') {
    Send-File $Ctx $request.Url.AbsolutePath
    return
  }
  Send-Json $Ctx 405 @{ message = 'Method not allowed' }
}

$listener = New-Object System.Net.HttpListener
$listener.IgnoreWriteExceptions = $true
if ($lanMode) {
  $listener.Prefixes.Add("http://+:$Port/")
} else {
  $listener.Prefixes.Add("http://localhost:$Port/")
}
try {
  $listener.Start()
} catch {
  if ($lanMode) {
    Write-Host ''
    Write-Host '[Warning] LAN mode needs a one-time administrator setup.'
    Write-Host '          Right-click setup-lan.cmd and choose "Run as administrator", then retry.'
    Write-Host '          Falling back to localhost only for now.'
    $lanMode = $false
    $listener = New-Object System.Net.HttpListener
    $listener.IgnoreWriteExceptions = $true
    $listener.Prefixes.Add("http://localhost:$Port/")
    try {
      $listener.Start()
    } catch {
      Write-Host ''
      Write-Host "Cannot start the local server: $($_.Exception.Message)"
      Write-Host "Port $Port may be in use. Close the other program or change PORT in .env."
      exit 1
    }
  } else {
    Write-Host ''
    Write-Host "Cannot start the local server: $($_.Exception.Message)"
    Write-Host "Port $Port may be in use. Close the other program or change PORT in .env."
    exit 1
  }
}

Write-Host ''
Write-Host 'English Speaking Practice - local server'
Write-Host "URL: http://localhost:$Port/"
if ($lanMode) {
  $ips = @()
  try {
    $ips = @([Net.Dns]::GetHostAddresses([Net.Dns]::GetHostName()) | Where-Object {
      $_.AddressFamily -eq 'InterNetwork' -and -not [Net.IPAddress]::IsLoopback($_)
    } | ForEach-Object { $_.IPAddressToString })
  } catch { }
  Write-Host 'LAN mode: open one of these URLs on your phone (same Wi-Fi):'
  if ($ips.Count -gt 0) {
    foreach ($ip in $ips) { Write-Host "  http://${ip}:$Port/" }
  } else {
    Write-Host '  (no LAN IPv4 address found - check your Wi-Fi connection)'
  }
  Write-Host 'Note: phone browsers allow the microphone only on HTTPS or localhost.'
  Write-Host '      If voice input is blocked, see the README section for phones.'
}
if ($apiKey) {
  Write-Host "Model: $model  |  API: $baseUrl"
} else {
  Write-Host '[Warning] OPENAI_API_KEY is not set. Copy .env.example to .env, fill in your key, then restart.'
}
Write-Host 'Press Ctrl+C to stop.'
Write-Host ''

if (-not $NoBrowser) {
  Start-Process "http://localhost:$Port/"
}

while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  try {
    Handle-Request $ctx
  } catch {
    try { Send-Json $ctx 500 @{ message = 'Internal server error' } } catch { }
  } finally {
    try { $ctx.Response.Close() } catch { }
  }
}
