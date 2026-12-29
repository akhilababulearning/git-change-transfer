'use strict';

const { spawn } = require('node:child_process');

const MAX_OUTPUT = 32 * 1024 * 1024;
const VERSION_FILE = /(^|\/)(?:[^/]+\.(?:csproj|fsproj|vbproj|props|targets)|global\.json)$/i;

function runGit(cwd, args, input) {
    return new Promise((resolve, reject) => {
        const child = spawn('git', args, {
            cwd,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        const stdout = [];
        const stderr = [];
        let size = 0;
        let tooLarge = false;
        let spawnError;
        child.on('error', error => { spawnError = error; });
        child.stdin.on('error', () => {});
        for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]]) {
            stream.on('data', chunk => {
                size += chunk.length;
                if (size > MAX_OUTPUT) {
                    tooLarge = true;
                    child.kill();
                } else {
                    chunks.push(chunk);
                }
            });
        }
        child.on('close', code => {
            if (spawnError) {
                reject(new Error(`Unable to run Git: ${spawnError.message}`));
            } else if (tooLarge) {
                reject(new Error('Git output exceeds the 32 MB safety limit.'));
            } else if (code !== 0) {
                const detail = Buffer.concat(stderr).toString('utf8').trim()
                    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
                const error = new Error(detail || `Git exited with code ${code}.`);
                error.exitCode = code;
                reject(error);
            } else {
                resolve(Buffer.concat(stdout));
            }
        });
        child.stdin.end(input);
    });
}

class TransferError extends Error {
    constructor(title, detail, code) {
        super(`${title} ${detail}`);
        this.title = title;
        this.detail = detail;
        this.code = code;
    }
}

async function text(cwd, args) {
    return (await runGit(cwd, args)).toString('utf8').trim();
}

async function repositoryRoot(folder) {
    return text(folder, ['rev-parse', '--show-toplevel']);
}

async function requireClean(cwd) {
    const status = await runGit(cwd, [
        'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'
    ]);
    if (status.length !== 0) {
        const changes = status.toString('utf8').split('\0').filter(Boolean);
        const listed = changes.slice(0, 10).join('\n') + (changes.length > 10 ? `\n...and ${changes.length - 10} more.` : '');
        throw new TransferError('Your branch has uncommitted changes.',
            `Commit, stash, or move these files, then run the command again:\n\n${listed}`, 'DIRTY');
    }
}

async function currentHead(cwd) {
    return text(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
}

async function currentBranch(cwd) {
    try {
        return await text(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    } catch (error) {
        if (error.exitCode !== 1) throw error;
        throw new TransferError('You are not on a branch.', 'HEAD is detached. Switch to a local branch and try again.');
    }
}

async function behindUpstream(cwd) {
    try {
        const upstream = await text(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
        const count = Number(await text(cwd, ['rev-list', '--count', `HEAD..${upstream}`]));
        return { upstream, count };
    } catch {
        return { upstream: undefined, count: 0 };
    }
}

async function remotes(cwd) {
    const output = await text(cwd, ['remote']);
    return output ? output.split(/\r?\n/) : [];
}

async function remoteBranches(cwd, remote) {
    if (!remote || remote.startsWith('-')) throw new Error('Invalid remote name.');
    const output = await text(cwd, ['ls-remote', '--heads', '--', remote]);
    return output.split(/\r?\n/).filter(Boolean).map(line => {
        const match = /^([a-f0-9]{40,64})\trefs\/heads\/(.+)$/i.exec(line);
        if (!match) throw new Error('Git returned an unexpected remote branch entry.');
        return { commit: match[1], name: match[2] };
    });
}

async function fetchBranch(cwd, remote, branch) {
    if (!remote || remote.startsWith('-')) throw new Error('Invalid remote name.');
    await runGit(cwd, ['check-ref-format', '--branch', branch]);
    const ref = `refs/remotes/${remote}/${branch}`;
    await runGit(cwd, ['check-ref-format', ref]);
    await runGit(cwd, ['fetch', '--no-tags', '--', remote, `refs/heads/${branch}:${ref}`]);
    return ref;
}

async function resolveCommit(cwd, value) {
    if (!/^[a-f0-9]{7,64}$/i.test(value)) {
        throw new TransferError('Invalid commit ID.', 'Enter a commit ID using at least 7 hexadecimal characters.');
    }
    try {
        return await text(cwd, ['rev-parse', '--verify', `${value}^{commit}`]);
    } catch {
        throw new TransferError(`Commit ${value} was not found.`,
            'Check the ID and make sure the commit is on the source branch you selected.');
    }
}

async function isAncestor(cwd, ancestor, descendant) {
    try {
        await runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
        return true;
    } catch (error) {
        if (error.exitCode === 1) return false;
        throw error;
    }
}

async function range(cwd, startInput, endInput, sourceRef) {
    const start = await resolveCommit(cwd, startInput);
    const end = await resolveCommit(cwd, endInput);
    const source = await text(cwd, ['rev-parse', '--verify', `${sourceRef}^{commit}`]);
    if (!await isAncestor(cwd, end, source)) {
        throw new TransferError('The last commit is not on the source branch.',
            'Choose a commit that belongs to the selected source branch.');
    }
    if (!await isAncestor(cwd, start, end)) {
        throw new TransferError('The commits are in the wrong order.',
            'The first commit must be an ancestor of the last commit. Check that the two IDs are not swapped.');
    }
    // For a merge commit the first parent is used, which yields the changes the merge brought in.
    const parents = (await text(cwd, ['rev-list', '--parents', '-n', '1', start])).split(' ');
    if (parents.length < 2) {
        throw new TransferError('The first commit has no parent.', 'The repository\'s initial commit cannot be used.');
    }
    return { start, end, base: parents[1], source };
}

async function changedFiles(cwd, base, end) {
    const data = (await runGit(cwd, [
        'diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', base, end, '--'
    ])).toString('utf8').split('\0');
    if (data[data.length - 1] === '') data.pop();
    if (data.length % 2 !== 0) throw new Error('Unexpected Git diff output.');
    const files = [];
    for (let i = 0; i < data.length; i += 2) {
        if (!/^[AMD]$/.test(data[i])) {
            throw new Error(`Unsupported change type: ${data[i]}.`);
        }
        files.push({ status: data[i], path: data[i + 1] });
    }
    return files;
}

async function treeEntries(cwd, commit) {
    const data = (await runGit(cwd, ['ls-tree', '-r', '-z', commit])).toString('utf8').split('\0');
    const result = new Map();
    for (const entry of data.filter(Boolean)) {
        const match = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)$/i.exec(entry);
        if (!match) throw new Error('Unexpected Git tree output.');
        result.set(match[4], { mode: match[1], oid: match[3] });
    }
    return result;
}

function frameworkValues(contents) {
    const values = [];
    const pattern = /<TargetFramework(?:s|Version)?(?:\s[^>]*)?>([^<]+)<\/TargetFramework(?:s|Version)?>/gi;
    for (const match of contents.matchAll(pattern)) values.push(match[1].trim());
    return [...new Set(values)].sort();
}

async function frameworkDifferences(cwd, target, source) {
    const [targetTree, sourceTree] = await Promise.all([treeEntries(cwd, target), treeEntries(cwd, source)]);
    const paths = [...new Set([...targetTree.keys(), ...sourceTree.keys()])]
        .filter(path => VERSION_FILE.test(path)).sort();
    if (paths.length > 200) {
        throw new Error('More than 200 framework configuration files found; narrow the repository before continuing.');
    }
    const differences = [];
    for (const path of paths) {
        const a = targetTree.get(path);
        const b = sourceTree.get(path);
        if ((a && a.mode !== '100644' && a.mode !== '100755') ||
            (b && b.mode !== '100644' && b.mode !== '100755')) continue;
        const versions = async entry => {
            if (!entry) return [];
            const contents = (await runGit(cwd, ['cat-file', 'blob', entry.oid])).toString('utf8');
            if (/global\.json$/i.test(path)) {
                try {
                    const json = JSON.parse(contents);
                    return json.sdk && json.sdk.version ? [`SDK ${json.sdk.version}`] : [];
                } catch {
                    return ['unparseable global.json'];
                }
            }
            return frameworkValues(contents);
        };
        const targetVersions = await versions(a);
        const sourceVersions = await versions(b);
        if (targetVersions.join('\0') !== sourceVersions.join('\0')) {
            differences.push({ path, target: targetVersions, source: sourceVersions });
        }
    }
    return differences;
}

async function createPatch(cwd, base, end, files) {
    if (files.length === 0) throw new Error('Select at least one file.');
    const [before, after] = await Promise.all([treeEntries(cwd, base), treeEntries(cwd, end)]);
    for (const path of files) {
        if ([before.get(path), after.get(path)].some(entry => entry && entry.mode === '160000')) {
            throw new Error('Submodule changes are not supported.');
        }
    }
    return runGit(cwd, [
        'diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv',
        base, end, '--', ...files.map(path => `:(top,literal)${path}`)
    ]);
}

// Files that cannot be patched because the target branch no longer has (or never had) them.
async function missingFiles(cwd, head, files) {
    const tree = await treeEntries(cwd, head);
    return files.filter(file => file.status !== 'A' && !tree.has(file.path));
}

async function requireUnchanged(cwd, expectedHead, expectedBranch) {
    await requireClean(cwd);
    if (await currentHead(cwd) !== expectedHead || await currentBranch(cwd) !== expectedBranch) {
        throw new TransferError('Your branch changed after the preview.', 'Run the command again.');
    }
}

async function succeeds(cwd, args, input) {
    try {
        await runGit(cwd, args, input);
        return true;
    } catch (error) {
        if (error.exitCode === undefined) throw error;
        return false;
    }
}

async function applyPatch(cwd, patch, expectedHead, expectedBranch, { merge = false } = {}) {
    if (!patch.length) throw new TransferError('Nothing to apply.', 'The selected files produced an empty patch.');
    await requireUnchanged(cwd, expectedHead, expectedBranch);
    if (!merge) {
        try {
            await runGit(cwd, ['apply', '--check', '--binary', '-'], patch);
        } catch (error) {
            if (await succeeds(cwd, ['apply', '--check', '--reverse', '--binary', '-'], patch)) {
                throw new TransferError('These changes are already in your branch.', 'There is nothing to apply.', 'APPLIED');
            }
            throw new TransferError('The changes do not apply cleanly to your branch.', error.message, 'CONFLICT');
        }
        await requireUnchanged(cwd, expectedHead, expectedBranch);
        await runGit(cwd, ['apply', '--binary', '-'], patch);
        return { conflicts: [] };
    }

    let failure;
    try {
        await runGit(cwd, ['apply', '--3way', '--binary', '-'], patch);
    } catch (error) {
        failure = error;
    }
    const names = async args => (await runGit(cwd, args)).toString('utf8').split('\0').filter(Boolean);
    const conflicts = [...new Set(await names(['diff', '--name-only', '-z', '--diff-filter=U']))];
    if (failure && !conflicts.length) {
        throw new TransferError('The changes could not be merged. Nothing was applied.', failure.message);
    }
    // --3way stages its result; unstage everything that does not need conflict resolution.
    const staged = (await names(['diff', '--cached', '--name-only', '-z', '--no-renames']))
        .filter(path => !conflicts.includes(path));
    if (staged.length) {
        await runGit(cwd, ['reset', '-q', '--', ...staged.map(path => `:(top,literal)${path}`)]);
    }
    return { conflicts };
}

module.exports = {
    VERSION_FILE, TransferError, runGit, repositoryRoot, requireClean, currentHead, currentBranch, behindUpstream,
    remotes, remoteBranches, fetchBranch, range, changedFiles, frameworkDifferences, createPatch, missingFiles,
    applyPatch
};
