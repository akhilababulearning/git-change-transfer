'use strict';

const vscode = require('vscode');
const git = require('./core');

function display(value) {
    return value.replace(/[\x00-\x1f\x7f]/g, '?');
}

let output;

// Modal dialogs stay in the middle of the screen and show the full text.
function popup(kind, message, detail, ...buttons) {
    const show = {
        info: vscode.window.showInformationMessage,
        warning: vscode.window.showWarningMessage,
        error: vscode.window.showErrorMessage
    }[kind];
    return show(message, { modal: true, detail }, ...buttons);
}

function list(items) {
    return items.slice(0, 10).map(display).join('\n') + (items.length > 10 ? `\n...and ${items.length - 10} more.` : '');
}

function explain(error) {
    if (error.title) return { title: error.title, detail: error.detail };
    const message = error.message;
    if (/not a git repository/i.test(message)) {
        return { title: 'This folder is not a Git repository.', detail: 'Open the repository folder and try again.' };
    }
    if (/authentication failed|could not read username|permission denied|access denied/i.test(message)) {
        return { title: 'Git could not sign in to the remote.', detail: `Run "git fetch" in a terminal to sign in, then retry.\n\n${message}` };
    }
    if (/could not resolve host|unable to access|could not read from remote/i.test(message)) {
        return { title: 'The remote could not be reached.', detail: `Check your network or VPN.\n\n${message}` };
    }
    return { title: 'Something went wrong.', detail: message };
}

async function showError(error) {
    const { title, detail } = explain(error);
    output.appendLine(`[${new Date().toISOString()}] ${title}\n${detail}\n`);
    const lines = detail.split('\n');
    const short = lines.slice(0, 15).join('\n') + (lines.length > 15 ? '\n...' : '');
    if (await popup('error', title, short, 'Show details') === 'Show details') output.show();
}

async function showResult(result, count) {
    const conflicted = result.conflicts.length;
    const action = conflicted
        ? await popup('warning', `Applied with ${conflicted} conflicted file(s).`,
            `Resolve these before committing:\n\n${list(result.conflicts)}\n\nNothing was committed or pushed.`,
            'Open Source Control')
        : await popup('info', `Success: ${count} file change(s) applied.`,
            'Review and test them before committing. Nothing was committed or pushed.', 'Open Source Control');
    if (action) await vscode.commands.executeCommand('workbench.view.scm');
}

async function apply(root, patch, head, branch, count) {
    const run = merge => vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Checking and applying the patch' },
        () => git.applyPatch(root, patch, head, branch, { merge })
    );
    let result;
    try {
        result = await run(false);
    } catch (error) {
        if (error.code === 'APPLIED') return popup('info', error.title, error.detail);
        if (error.code !== 'CONFLICT') throw error;
        output.appendLine(`${error.title}\n${error.detail}\n`);
        const choice = await popup('warning', error.title,
            `${error.detail.split('\n').slice(0, 12).join('\n')}\n\n` +
            'You can merge instead. Conflicting sections will be marked in the files for you to resolve.',
            'Merge and mark conflicts', 'Show details');
        if (choice === 'Show details') output.show();
        if (choice !== 'Merge and mark conflicts') return;
        result = await run(true);
    }
    await showResult(result, count);
}

async function chooseWorkspace() {
    const folders = vscode.workspace.workspaceFolders || [];
    if (!folders.length) throw new Error('Open the target Git repository as a workspace first.');
    if (folders.length === 1) return folders[0];
    const choice = await vscode.window.showQuickPick(
        folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder })),
        { placeHolder: 'Choose the target repository workspace' }
    );
    return choice && choice.folder;
}

async function transfer() {
    const folder = await chooseWorkspace();
    if (!folder) return;
    if (folder.uri.scheme !== 'file') throw new Error('Only local filesystem workspaces are supported.');
    const root = await git.repositoryRoot(folder.uri.fsPath);
    await git.requireClean(root);
    const head = await git.currentHead(root);
    const branch = await git.currentBranch(root);
    const availableRemotes = await git.remotes(root);
    if (!availableRemotes.length) throw new Error('This repository has no Git remotes.');
    const behind = await git.behindUpstream(root);
    if (behind.count && await popup('warning',
        `"${display(branch)}" is ${behind.count} commit(s) behind ${display(behind.upstream)}.`,
        'Changes may fail to apply or conflict. Pull the latest changes first, or continue with the current state.',
        'Continue anyway') !== 'Continue anyway') return;

    const remote = await vscode.window.showQuickPick(availableRemotes, { placeHolder: 'Choose the source remote' });
    if (!remote) return;
    const permission = await vscode.window.showWarningMessage(
        `Contact remote "${display(remote)}" to list branches? Git may use your configured credential helper.`,
        { modal: true }, 'List branches'
    );
    if (permission !== 'List branches') return;
    const branches = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Listing remote branches' },
        () => git.remoteBranches(root, remote)
    );
    if (!branches.length) throw new Error('No remote branches were found.');
    const source = await vscode.window.showQuickPick(
        branches.map(item => ({ label: display(item.name), description: item.commit.slice(0, 12), name: item.name })),
        { placeHolder: 'Choose the source branch' }
    );
    if (!source) return;
    const fetch = await vscode.window.showWarningMessage(
        `Fetch "${display(remote)}/${display(source.name)}"? This updates its remote-tracking ref, but not your current branch.`,
        { modal: true }, 'Fetch'
    );
    if (fetch !== 'Fetch') return;
    const ref = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Fetching the source branch' },
        () => git.fetchBranch(root, remote, source.name)
    );

    const start = await vscode.window.showInputBox({
        title: 'First commit to include',
        prompt: 'Enter the first commit ID. Its changes are included.',
        ignoreFocusOut: true
    });
    if (!start) return;
    const end = await vscode.window.showInputBox({
        title: 'Last commit to include',
        prompt: 'Enter the last commit ID. It must be on the fetched branch.',
        ignoreFocusOut: true
    });
    if (!end) return;
    const selectedRange = await git.range(root, start.trim(), end.trim(), ref);
    const [files, differences] = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Comparing changes and framework versions' },
        () => Promise.all([
            git.changedFiles(root, selectedRange.base, selectedRange.end),
            git.frameworkDifferences(root, head, selectedRange.end)
        ])
    );
    if (!files.length) {
        await popup('info', 'No changes found.', 'There are no file changes in the selected range.');
        return;
    }

    let candidates = files;
    if (differences.length) {
        const summary = differences.slice(0, 8).map(item =>
            `${display(item.path)}: target [${item.target.map(display).join(', ') || 'none'}], source [${item.source.map(display).join(', ') || 'none'}]`
        ).join('\n');
        const report = await vscode.workspace.openTextDocument({
            language: 'plaintext',
            content: `Framework differences (heuristic; review the full diff)\n\n${summary}` +
                (differences.length > 8 ? `\n...and ${differences.length - 8} more.` : '') +
                '\n\nExcluding framework files may omit required project references. Including them may change target versions.\n' +
                'This extension does not automatically adapt framework versions.\n'
        });
        await vscode.window.showTextDocument(report, { preview: true });
        const option = await popup('warning', 'Framework versions are different.',
            `${list(differences.map(item =>
                `${item.path}: yours [${item.target.join(', ') || 'none'}], source [${item.source.join(', ') || 'none'}]`
            ))}\n\nChoose how to handle project and framework files.`,
            'Exclude framework files', 'Allow selecting them');
        if (!option) return;
        if (option === 'Exclude framework files') {
            candidates = files.filter(file => !git.VERSION_FILE.test(file.path));
        }
    }
    if (!candidates.length) {
        await popup('info', 'Nothing left to apply.', 'No files remain after excluding framework files.');
        return;
    }
    const chosen = await vscode.window.showQuickPick(
        candidates.map(file => ({
            label: display(file.path),
            description: ({ A: 'Added', M: 'Modified', D: 'Deleted' })[file.status],
            path: file.path
        })),
        { canPickMany: true, placeHolder: 'Select files to include; renames appear as separate deletes and additions' }
    );
    if (!chosen || !chosen.length) return;
    let selectedPaths = chosen.map(item => item.path);
    const missing = await git.missingFiles(root, head, files.filter(file => selectedPaths.includes(file.path)));
    if (missing.length) {
        const skip = await popup('warning', `${missing.length} selected file(s) do not exist in "${display(branch)}".`,
            `${list(missing.map(file => file.path))}\n\nTheir changes cannot be applied. Skip them and continue with the rest?`,
            'Skip these files');
        if (skip !== 'Skip these files') return;
        const skipped = new Set(missing.map(file => file.path));
        selectedPaths = selectedPaths.filter(path => !skipped.has(path));
        if (!selectedPaths.length) {
            await popup('info', 'Nothing left to apply.', 'All selected files were skipped.');
            return;
        }
    }
    const [patch, history] = await Promise.all([
        git.createPatch(root, selectedRange.base, selectedRange.end, selectedPaths),
        git.runGit(root, ['log', '--no-color', '--format=%h  %an  %s', `${selectedRange.base}..${selectedRange.end}`])
    ]);
    if (!patch.length) throw new Error('The selected files produced an empty patch.');
    const frameworkReport = differences.length
        ? differences.map(item => `${display(item.path)}: target [${item.target.map(display).join(', ') || 'none'}], source [${item.source.map(display).join(', ') || 'none'}]`).join('\n')
        : 'No differences detected in supported framework files.';
    const document = await vscode.workspace.openTextDocument({
        language: 'diff',
        content: [
            `# Target: ${display(branch)} (${head})`,
            `# Source: ${display(remote)}/${display(source.name)}`,
            `# Inclusive range: ${selectedRange.start} .. ${selectedRange.end}`,
            '# This is a net file diff, not a replay of individual commits.',
            '# Framework comparison is heuristic; inspect project files and dependencies.',
            ...frameworkReport.split('\n').map(line => `# ${line}`),
            '# Source commits:',
            ...history.toString('utf8').trim().split('\n').map(line => `# ${display(line)}`),
            '',
            patch.toString('utf8')
        ].join('\n')
    });
    await vscode.window.showTextDocument(document, { preview: true });
    const confirm = await popup('warning', `Apply ${selectedPaths.length} file change(s) to "${display(branch)}"?`,
        `${list(selectedPaths)}\n\nThe diff is open in the editor. Cancel to keep it as a preview only.\n` +
        'Nothing will be committed or pushed.', 'Apply selected files');
    if (confirm !== 'Apply selected files') return;
    await apply(root, patch, head, branch, selectedPaths.length);
}

function activate(context) {
    output = vscode.window.createOutputChannel('Git Change Transfer');
    context.subscriptions.push(output, vscode.commands.registerCommand('gitChangeTransfer.transfer', async () => {
        try {
            await transfer();
        } catch (error) {
            await showError(error);
        }
    }));
}

module.exports = { activate, deactivate() {} };
