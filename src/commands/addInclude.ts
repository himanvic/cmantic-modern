import * as vscode from 'vscode';
import SourceDocument from '../SourceDocument';
import { logger } from '../extension';
import { showSingleQuickPick } from '../QuickPick';


interface IncludeItem extends vscode.QuickPickItem {
    insertText: string;
    kind?: vscode.CompletionItemKind;
}

const re_validIncludeStatement = /^\s*#\s*include\s*(?:<[^<>\r\n]+>|"[^"\r\n]+")\s*$/;

export async function addInclude(sourceDoc?: SourceDocument): Promise<boolean | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        logger.alertError('No active text editor detected.');
        return;
    }

    const activeEditor = editor;
    const doc = sourceDoc ?? new SourceDocument(activeEditor.document);
    const currentPosition = getCurrentPositionFromEditor(activeEditor);
    const newIncludePositions = doc.findPositionForNewInclude(currentPosition);

    let includePosition: vscode.Position | undefined;
    let includeText = '#include ';
    let userAcceptedInput = false;
    let completionRequestId = 0;
    let editChain: Promise<unknown> = Promise.resolve();
    const eol = doc.endOfLine;
    const editOptions = { undoStopBefore: false, undoStopAfter: false };

    function enqueueEdit(callback: (editBuilder: vscode.TextEditorEdit) => void): Promise<boolean> {
        const nextEdit = editChain.then(() => activeEditor.edit(callback, editOptions), () => false);
        editChain = nextEdit;
        return nextEdit;
    }

    async function onDidChangeValue(value: string, quickPick: vscode.QuickPick<IncludeItem>): Promise<void> {
        const thisRequestId = ++completionRequestId;

        if (includePosition && value.length < includeText.length
                && (includeText.endsWith('"') || includeText.endsWith('<'))) {
            const posToDelete = includePosition;
            includePosition = undefined;
            includeText = value;
            quickPick.items = [];
            await enqueueEdit(edit => {
                if (posToDelete.line < doc.lineCount) {
                    edit.delete(doc.lineAt(posToDelete).rangeIncludingLineBreak);
                }
            });
            return;
        }

        if (!includePosition) {
            if (value.endsWith('"')) {
                includePosition = newIncludePositions.project;
            } else if (value.endsWith('<')) {
                includePosition = newIncludePositions.system;
            } else {
                includeText = value;
                return;
            }

            const insertPos = includePosition;
            includeText = value;
            await enqueueEdit(edit => edit.insert(insertPos, eol));
        }

        const currentIncludePos = includePosition;
        if (!currentIncludePos) {
            return;
        }

        await enqueueEdit(edit => {
            if (currentIncludePos.line < doc.lineCount) {
                edit.replace(doc.lineAt(currentIncludePos).range, value);
            }
        });

        if (currentIncludePos.line >= doc.lineCount) {
            return;
        }

        const line = doc.lineAt(currentIncludePos);
        const items = await getIncludeCompletions(doc, line.range.end);
        if (thisRequestId === completionRequestId) {
            quickPick.items = items;
        }
    }

    function onWillAccept(quickPick: vscode.QuickPick<IncludeItem>): boolean {
        if (re_validIncludeStatement.test(quickPick.value)) {
            includeText = quickPick.value.trim();
            userAcceptedInput = true;
            return true;
        }

        const item = quickPick.selectedItems[0];
        if (item) {
            const isFolder = item.kind === vscode.CompletionItemKind.Folder || item.insertText.endsWith('/');
            includeText = buildIncludeValue(quickPick.value, item.insertText, isFolder);

            if (isFolder) {
                quickPick.value = includeText;
                void onDidChangeValue(includeText, quickPick);
                return false;
            }
        } else {
            includeText = quickPick.value.trim();
        }

        userAcceptedInput = true;
        return true;
    }

    await showSingleQuickPick<IncludeItem>([], {
        title: 'Enter an include statement',
        value: includeText,
        ignoreFocusOut: true,
        onDidChangeValue: onDidChangeValue,
        onWillAccept: onWillAccept
    });

    await editChain;

    if (includePosition && includePosition.line < doc.lineCount) {
        const line = doc.lineAt(includePosition);
        if (userAcceptedInput) {
            if (re_validIncludeStatement.test(includeText)) {
                return activeEditor.edit(edit => edit.replace(line.range, includeText), editOptions);
            } else {
                logger.alertInformation('This doesn\'t seem to be a valid include statement. It wasn\'t added.');
            }
        }
        await activeEditor.edit(edit => edit.delete(line.rangeIncludingLineBreak), editOptions);
    }
}

function buildIncludeValue(currentValue: string, insertText: string, isFolder: boolean): string {
    let result: string;
    if (insertText.startsWith('<') || insertText.startsWith('"')) {
        const openIndex = Math.max(currentValue.lastIndexOf('<'), currentValue.lastIndexOf('"'));
        result = (openIndex !== -1 ? currentValue.slice(0, openIndex) : '#include ') + insertText;
    } else {
        const lastDelimiterIndex = Math.max(
                currentValue.lastIndexOf('/'),
                currentValue.lastIndexOf('\\'),
                currentValue.lastIndexOf('<'),
                currentValue.lastIndexOf('"')
        );
        result = lastDelimiterIndex !== -1
                ? currentValue.slice(0, lastDelimiterIndex + 1) + insertText
                : currentValue + insertText;
    }

    if (!isFolder) {
        const openAngle = result.indexOf('<');
        const openQuote = result.indexOf('"');
        if (openAngle !== -1 && (openQuote === -1 || openAngle < openQuote) && !result.endsWith('>')) {
            result += '>';
        } else if (openQuote !== -1 && (openAngle === -1 || openQuote < openAngle)
                && !result.includes('"', openQuote + 1)) {
            result += '"';
        }
    }

    return result;
}

async function getIncludeCompletions(sourceDoc: SourceDocument, position: vscode.Position): Promise<IncludeItem[]> {
    let completions: vscode.CompletionList | undefined;
    try {
        completions = await vscode.commands.executeCommand<vscode.CompletionList>(
                'vscode.executeCompletionItemProvider', sourceDoc.uri, position);
    } catch {
        return [];
    }

    const includeItems: IncludeItem[] = [];
    for (const item of completions?.items ?? []) {
                const rawLabel = item.label as string | { label: string };
        const labelText = typeof rawLabel === 'string' ? rawLabel : rawLabel.label;
        const rawInsertText = item.insertText instanceof vscode.SnippetString
                ? item.insertText.value.replace(/\$\d+|\$\{\d+:?([^}]*)\}/g, '$1')
                : (item.insertText ?? labelText);

        let formattedLabel: string;
        switch (item.kind) {
        case vscode.CompletionItemKind.Folder:
            formattedLabel = '$(folder) ' + rawInsertText;
            break;
        case vscode.CompletionItemKind.File:
        case vscode.CompletionItemKind.Unit:
        case vscode.CompletionItemKind.Module:
        case undefined:
            formattedLabel = '$(file) ' + rawInsertText;
            break;
        default:
            continue;
        }

        includeItems.push({
            label: formattedLabel,
            insertText: rawInsertText,
            kind: item.kind,
            alwaysShow: true
        });
    }

    return includeItems;
}

function getCurrentPositionFromEditor(editor: vscode.TextEditor): vscode.Position | undefined {
    let pos: vscode.Position | undefined;
    for (const visibleRange of editor.visibleRanges) {
        if (!pos?.isAfter(visibleRange.end)) {
            pos = visibleRange.end;
        }
    }
    return pos;
}
