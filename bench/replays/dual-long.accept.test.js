// Hidden acceptance test for the "two long flags" feature (upstream 8263b7f).
// Behaviour only: the error message wording is the implementer's choice.
const fs = require('fs');
const path = require('path');
const { Command, Option } = require('../');

describe('two long flags when there is no short flag', () => {
  test.each([
    '--ws, --workspace <name>',
    '--ws|--workspace <name>',
    '--ws --workspace <name>',
  ])('%p: the second flag names the option, both flags work', (flags) => {
    const program = new Command();
    program.exitOverride().option(flags, 'use a custom workspace');
    program.parse(['--ws', 'a'], { from: 'user' });
    expect(program.opts().workspace).toBe('a');

    const again = new Command();
    again.exitOverride().option(flags, 'use a custom workspace');
    again.parse(['--workspace', 'b'], { from: 'user' });
    expect(again.opts().workspace).toBe('b');
  });

  test('help lists both flags', () => {
    const program = new Command();
    program.option('--ws, --workspace <name>', 'use a custom workspace');
    expect(program.helpInformation()).toMatch(/--ws, --workspace <name> +use a custom workspace/);
  });

  test('the option knows both flags', () => {
    const option = new Option('--ws, --workspace <name>');
    expect(option.attributeName()).toBe('workspace');
    expect(option.long).toBe('--workspace');
    expect(option.is('--ws')).toBe(true);
    expect(option.is('--workspace')).toBe(true);
  });
});

describe('flags that must still be accepted or rejected', () => {
  test.each(['--both, -b', '--ws, --workspace', '-p, --port <number>', '--trace'])('%p is accepted', (flags) => {
    expect(() => new Option(flags)).not.toThrow();
  });

  test.each([
    '--one, --two, --three', // too many long flags
    '---triple', // three dashes
    '-ws', // short flag with more than one character
    '-a, -b', // too many short flags
    '-a, -b, --long',
    'sdkjhskjh', // no flags
  ])('%p is rejected', (flags) => {
    expect(() => new Option(flags)).toThrow();
  });
});

test('the Readme documents an option with two long flags', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'Readme.md'), 'utf8');
  expect(readme).toMatch(/\.option\('--[\w-]+, --[\w-]+/);
});
