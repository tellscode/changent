#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const readme = readFileSync('README.md', 'utf8');
const operator = readFileSync('docs/operator.md', 'utf8');
const makefile = readFileSync('Makefile', 'utf8');
const targets = ['init', 'start', 'stop', 'restart', 'status', 'logs', 'authorized', 'add-project', 'remove-project', 'test'];
for (const target of targets) {
  if (!new RegExp(`^${target}:`, 'm').test(makefile)) throw new Error(`Makefile missing target ${target}`);
  if (!readme.includes(`make ${target}`) && !operator.includes(`make ${target}`)) throw new Error(`Docs missing make ${target}`);
}
const text = `${readme}\n${operator}`.toLowerCase();
for (const term of ['/data', '/app/config/access.json', '/run/secrets/app_master_key', '.secrets/master.key', 'full replacement', 'auto-apply', 'headless', 'pinned', 'current credential values', 'unmanaged', 'restart', 'opencode', 'mit']) {
  if (!text.includes(term.toLowerCase())) throw new Error(`Docs missing required topic: ${term}`);
}
console.log('Documentation command/topic check passed.');
