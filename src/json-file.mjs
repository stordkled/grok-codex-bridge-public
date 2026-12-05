import fs from 'node:fs';

// Windows PowerShell can save UTF-8 with a BOM, which JSON.parse rejects.
export function parseJsonText(text) {
  return JSON.parse(String(text).replace(/^﻿/, ''));
}

export function readJsonFile(file) {
  return parseJsonText(fs.readFileSync(file, 'utf8'));
}
