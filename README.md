# Git Change Transfer

A VS Code extension to preview and selectively apply a commit range from a remote branch to the current local branch.

## Purpose

Git Change Transfer helps move selected changes from a remote Git branch into your current local branch without cherry-picking entire commits or switching branches. It fetches the source branch, previews the net changes across a commit range, lets you choose individual files, compares framework versions, and applies only the selected files to your existing working tree.

Use it when you need to transfer a feature, fix, or set of changes from one repository branch while keeping control over exactly which files are included.

### Condensing development commits into one feature commit

During development, work may be spread across multiple commits. To prepare one clean feature commit for another branch:

1. Create and check out a new feature branch in the target repository.
2. Fetch the source branch containing the development commits.
3. Select the first and last commits of the development range.
4. Preview the combined net changes and select the files to transfer.
5. Apply the changes to the feature branch; the extension leaves the result unstaged.
6. Review the changes, then create one commit on the feature branch.

The extension does not create or replay commits. It applies the net diff of the selected commit range, allowing you to commit the transferred work once when ready.

## Install

Install **Git Change Transfer** from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=akhilababulearning.git-change-transfer), or run `ext install akhilababulearning.git-change-transfer` in the VS Code Command Palette.

## Usage

1. Open the target local Git repository in VS Code.
2. Open the Command Palette with **Ctrl+Shift+P** (Windows/Linux) or **Cmd+Shift+P** (macOS).
3. Run **Git Change Transfer: Preview and Apply**.
4. Select the source remote and branch.
5. Enter the first and last commit IDs for the range.
6. Review the generated file list and framework comparison.
7. Select the files you want to apply.
8. Review the diff, then confirm the apply operation.

The start commit is inclusive. Git must be installed and available on `PATH`, and the target repository must have a clean working tree.

## Try it locally

1. Open this folder in VS Code.
2. Press **F5** to launch the Extension Development Host.
3. In the new window, open the target Git repository as a trusted workspace.
4. Run **Git Change Transfer: Preview and Apply** from the Command Palette.
5. Choose the remote and branch, confirm the fetch, and enter the first and last commit IDs.
6. Select files, review the diff, and optionally confirm applying it.

Git must be installed and available on `PATH`. Remote access uses the user's existing Git configuration and credential helper. No credentials or repository contents are sent to any service by the extension itself; Git contacts the chosen remote to list and fetch its branch.

## Safety and limitations

- The target must be an existing branch with a clean index and worktree, including untracked files. The extension never stashes, switches branches, commits, or pushes.
- Fetch updates the selected remote-tracking ref. Non-fast-forward updates fail rather than being forced.
- The start commit is **inclusive**, and both commits must be in the source branch's ancestry. The initial commit cannot be first; for a merge commit, the changes it brought into its first parent are used.
- The preview is a **net diff** from the first commit's parent to the last commit. It is not a cherry-pick or a replay of individual commits. Merge histories may include additional changes. Source commit authors are shown in the preview.
- File selection is per file, not per hunk. Renames appear as an addition and deletion; select both when needed. Dependencies between files are not determined automatically. Submodule changes are unsupported.
- The framework comparison is a best-effort comparison of target-framework tags in project/props/targets files and the SDK version in `global.json`. MSBuild conditions, imported properties, package compatibility, and runtime behavior are not evaluated. Project files can be excluded or individually selected; versions are **not** automatically adapted.
- Applying checks that the target branch, commit, and clean worktree have not changed, then runs `git apply --check` before `git apply`. If that fails, you can opt in to a 3-way merge that leaves conflict markers for you to resolve (conflicted files remain unmerged in Source Control; other changes stay unstaged). Selected files missing from your branch can be skipped.
- Errors and results appear as popups. Full Git messages are in the **Git Change Transfer** output channel.
- The preview can contain source code or secrets present in the selected changes. Review it carefully, especially before sharing or publishing. The extension does not scan for secrets.
- The extension does not run builds or tests. Review the resulting changes and run appropriate validation manually.

## Development

Node.js and Git are required. No runtime npm packages are needed.

```powershell
npm run check
npm test
```

To publish a new version, update `version` in `package.json` and run the **Publish VS Code extension** workflow from the repository's Actions tab. The workflow requires the `VSCE_PAT` repository secret with Marketplace **Manage** permission.
