import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const readme = readFileSync('README.md', 'utf8').replaceAll('\r\n', '\n');
const sections = readme.split(/^## /m);
const installHeading = 'Install';
const maintainerHeading = 'Optional maintainer workflow';
const install = sections.find(section => section.startsWith(`${installHeading}\n`)) ?? '';
const maintainer = sections.find(section => section.startsWith(`${maintainerHeading}\n`)) ?? '';

/** Require one consumer section followed by one maintainer section. */
function assertInstallSectionOrder(documentSections: readonly string[]): void {
  const installHeadings = documentSections
    .map(section => section.split('\n', 1)[0])
    .filter(heading => heading === installHeading || heading === maintainerHeading);
  assert.deepEqual(installHeadings, [installHeading, maintainerHeading], 'Install must appear once and before the optional maintainer workflow');
}

test('Install opens with complete npm and Bun registry journeys in a fresh project', () => {
  assertInstallSectionOrder(sections);
  const blocks = [...install.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map(match => match[1].trim().split('\n'));
  for (const [index, installCommand, host] of [
    [0, 'npm install', 'npx --no-install pm'],
    [1, 'bun add', 'bunx --bun --no-install pm'],
  ] as const) {
    assert.deepEqual(blocks[index], [
      `${installCommand} @unbrained/pm-case @unbrained/pm-cli`,
      `${host} init demo --defaults --agent-guidance skip --no-merge-fence`,
      `${host} package install ./node_modules/@unbrained/pm-case`,
      `${host} case --help`,
    ]);
  }
  assert.match(install, /fresh project/i);
  assert.doesNotMatch(install, /unpublished|after (?:public )?publication/i);
  assert.match(install, /no standalone executable/i);
  assert.match(install, /`pm install npm:@unbrained\/pm-case`/);
  for (const runner of ['', 'npx --package @unbrained/pm-cli ', 'bunx --bun --package @unbrained/pm-cli ']) {
    assert.ok(install.includes(`\`${runner}pm package install npm:@unbrained/pm-case\``));
  }
});

test('installation section order rejects every earlier maintainer placement and ambiguous headings', () => {
  const withoutMaintainer = sections.filter(section => section !== maintainer);
  const installIndex = withoutMaintainer.indexOf(install);
  const orderError = { message: /Install must appear once and before the optional maintainer workflow/ };
  for (let index = 1; index <= withoutMaintainer.length; index++) {
    const reordered = withoutMaintainer.toSpliced(index, 0, maintainer);
    if (index <= installIndex) {
      assert.throws(() => assertInstallSectionOrder(reordered), orderError, `maintainer position ${index}`);
    } else {
      assert.doesNotThrow(() => assertInstallSectionOrder(reordered), `maintainer position ${index}`);
    }
  }
  for (const section of [install, maintainer]) {
    assert.throws(() => assertInstallSectionOrder(sections.filter(entry => entry !== section)), orderError);
    assert.throws(() => assertInstallSectionOrder([...sections, section]), orderError);
  }
});

test('checkout, archive review and release setup belong to the optional maintainer workflow', () => {
  for (const instruction of ['clean checkout', 'npm ci', 'npm pack --silent', 'npm install "$archive"', 'trusted publisher']) {
    assert.ok(maintainer.includes(instruction), instruction);
    assert.ok(!readme.replace(maintainer, '').includes(instruction), instruction);
  }
});

test('maintainers can check both the GitHub rendering and the next published npm README', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.ok(maintainer.includes(pkg.homepage));
  assert.ok(maintainer.includes(pkg.pm.catalog.links.npm));
  assert.match(maintainer, /after (?:the )?next publication/i);
});
