'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const core = require('../src/core');

function command(cwd, ...args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-change-transfer-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'target');
    const remote = path.join(root, 'remote.git');
    fs.mkdirSync(repo);
    command(repo, '-c', 'init.templateDir=', 'init', '-b', 'main');
    command(repo, 'config', 'user.name', 'Test User');
    command(repo, 'config', 'user.email', 'test@example.invalid');
    command(repo, 'config', 'commit.gpgsign', 'false');
    command(repo, 'config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, 'app.csproj'), '<Project><TargetFramework>net8.0</TargetFramework></Project>\n');
    fs.writeFileSync(path.join(repo, 'service.txt'), 'original\n');
    command(repo, 'add', '.');
    command(repo, 'commit', '-m', 'base');
    const base = command(repo, 'rev-parse', 'HEAD');
    command(repo, 'switch', '-c', 'source');
    fs.writeFileSync(path.join(repo, 'app.csproj'), '<Project><TargetFramework>net10.0</TargetFramework></Project>\n');
    fs.writeFileSync(path.join(repo, 'service.txt'), 'updated\n');
    command(repo, 'add', '.');
    command(repo, 'commit', '-m', 'first change');
    const start = command(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'new file.txt'), 'added\n');
    command(repo, 'add', '.');
    command(repo, 'commit', '-m', 'second change');
    const end = command(repo, 'rev-parse', 'HEAD');
    command(root, 'clone', '--bare', repo, remote);
    command(repo, 'switch', 'main');
    command(repo, 'remote', 'add', 'origin', remote);
    return { repo, base, start, end };
}

test('fetches a branch, previews an inclusive range, and applies selected files without a commit', async t => {
    const { repo, base, start, end } = fixture(t);
    assert.deepEqual(await core.remotes(repo), ['origin']);
    const branches = await core.remoteBranches(repo, 'origin');
    assert.ok(branches.some(branch => branch.name === 'source' && branch.commit === end));
    const ref = await core.fetchBranch(repo, 'origin', 'source');
    const range = await core.range(repo, start.slice(0, 10), end.slice(0, 10), ref);
    assert.equal(range.base, base);
    assert.deepEqual((await core.changedFiles(repo, range.base, range.end)).map(file => file.path).sort(),
        ['app.csproj', 'new file.txt', 'service.txt']);
    const differences = await core.frameworkDifferences(repo, base, end);
    assert.deepEqual(differences, [{ path: 'app.csproj', target: ['net8.0'], source: ['net10.0'] }]);
    const patch = await core.createPatch(repo, range.base, range.end, ['service.txt']);
    await core.applyPatch(repo, patch, base, 'main');
    assert.equal(fs.readFileSync(path.join(repo, 'service.txt'), 'utf8'), 'updated\n');
    assert.match(fs.readFileSync(path.join(repo, 'app.csproj'), 'utf8'), /net8\.0/);
    assert.equal(fs.existsSync(path.join(repo, 'new file.txt')), false);
    assert.equal(command(repo, 'rev-parse', 'HEAD'), base);
    assert.equal(command(repo, 'diff', '--cached', '--name-only'), '');
});

test('rejects dirty targets and a branch change after preview', async t => {
    const { repo, base, start, end } = fixture(t);
    const range = await core.range(repo, start, end, 'refs/heads/source');
    const patch = await core.createPatch(repo, range.base, range.end, ['service.txt']);
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'keep\n');
    await assert.rejects(() => core.applyPatch(repo, patch, base, 'main'), /uncommitted changes/i);
    assert.equal(fs.readFileSync(path.join(repo, 'untracked.txt'), 'utf8'), 'keep\n');
    fs.unlinkSync(path.join(repo, 'untracked.txt'));
    command(repo, 'switch', '-c', 'other');
    await assert.rejects(() => core.applyPatch(repo, patch, base, 'main'), /branch changed after the preview/i);
    assert.equal(fs.readFileSync(path.join(repo, 'service.txt'), 'utf8'), 'original\n');
});

test('rejects invalid ranges and refuses patches that conflict with the target', async t => {
    const { repo, base, start, end } = fixture(t);
    await assert.rejects(() => core.range(repo, 'not-a-commit', end, 'refs/heads/source'), /commit ID/i);
    await assert.rejects(() => core.range(repo, end, start, 'refs/heads/source'), /ancestor/i);
    await assert.rejects(() => core.range(repo, base, end, 'refs/heads/source'), /no parent/i);
    const range = await core.range(repo, start, end, 'refs/heads/source');
    const patch = await core.createPatch(repo, range.base, range.end, ['service.txt']);
    fs.writeFileSync(path.join(repo, 'service.txt'), 'different target\n');
    command(repo, 'add', 'service.txt');
    command(repo, 'commit', '-m', 'target change');
    const target = command(repo, 'rev-parse', 'HEAD');
    await assert.rejects(() => core.applyPatch(repo, patch, target, 'main'));
    assert.equal(fs.readFileSync(path.join(repo, 'service.txt'), 'utf8'), 'different target\n');
    assert.equal(command(repo, 'status', '--porcelain'), '');
});

test('merges on request, marking conflicts and leaving other changes unstaged', async t => {
    const { repo, start, end } = fixture(t);
    const range = await core.range(repo, start, end, 'refs/heads/source');
    const patch = await core.createPatch(repo, range.base, range.end, ['service.txt', 'new file.txt']);
    fs.writeFileSync(path.join(repo, 'service.txt'), 'different target\n');
    command(repo, 'commit', '-am', 'target change');
    const target = command(repo, 'rev-parse', 'HEAD');
    await assert.rejects(() => core.applyPatch(repo, patch, target, 'main'), { code: 'CONFLICT' });
    const result = await core.applyPatch(repo, patch, target, 'main', { merge: true });
    assert.deepEqual(result.conflicts, ['service.txt']);
    assert.match(fs.readFileSync(path.join(repo, 'service.txt'), 'utf8'), /^<<<<<<< /m);
    assert.match(command(repo, 'status', '--porcelain'), /\?\? "new file\.txt"/);
    assert.equal(command(repo, 'rev-parse', 'HEAD'), target);
});

test('reports already applied changes and files missing from the target', async t => {
    const { repo, start, end } = fixture(t);
    const range = await core.range(repo, start, end, 'refs/heads/source');
    const patch = await core.createPatch(repo, range.base, range.end, ['service.txt']);
    fs.writeFileSync(path.join(repo, 'service.txt'), 'updated\n');
    command(repo, 'commit', '-am', 'same change');
    const target = command(repo, 'rev-parse', 'HEAD');
    await assert.rejects(() => core.applyPatch(repo, patch, target, 'main'), { code: 'APPLIED' });
    command(repo, 'rm', '-q', 'service.txt');
    command(repo, 'commit', '-m', 'remove');
    const files = await core.changedFiles(repo, range.base, range.end);
    assert.deepEqual((await core.missingFiles(repo, 'HEAD', files)).map(file => file.path), ['service.txt']);
});

test('accepts a merge commit as the first commit', async t => {
    const { repo, base, end } = fixture(t);
    command(repo, 'merge', '--no-ff', '-m', 'merge', 'source');
    const merge = command(repo, 'rev-parse', 'HEAD');
    const range = await core.range(repo, merge, merge, 'refs/heads/main');
    assert.equal(range.base, base);
    assert.equal((await core.changedFiles(repo, range.base, range.end)).length,
        (await core.changedFiles(repo, base, end)).length);
});

test('selects literal filenames and transfers binary additions without selecting similarly named files', async t => {
    const { repo, base } = fixture(t);
    command(repo, 'switch', 'source');
    const binary = Buffer.from([0, 255, 17, 0, 42]);
    fs.writeFileSync(path.join(repo, 'star[1].txt'), binary);
    fs.writeFileSync(path.join(repo, 'star1.txt'), 'not selected\n');
    command(repo, 'add', '.');
    command(repo, 'commit', '-m', 'add matching names');
    const commit = command(repo, 'rev-parse', 'HEAD');
    command(repo, 'switch', 'main');
    const range = await core.range(repo, commit, commit, 'refs/heads/source');
    const patch = await core.createPatch(repo, range.base, range.end, ['star[1].txt']);
    await core.applyPatch(repo, patch, base, 'main');
    assert.deepEqual(fs.readFileSync(path.join(repo, 'star[1].txt')), binary);
    assert.equal(fs.existsSync(path.join(repo, 'star1.txt')), false);
});
