// Redirected native-command output may be decoded as CP932 by Windows shells.
// ASCII JSON escapes survive those decoders and recover the exact text on JSON.parse.
export function writeJson(value, stream = process.stdout, ascii = !stream.isTTY) {
  let json = JSON.stringify(value, null, 2) ?? 'null';
  if (ascii) json = json.replace(/[\u007f-\uffff]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  stream.write(json + '\n');
}
