import * as vscode from 'vscode';
import SourceDocument from '../SourceDocument';
import { logger } from '../extension';


const re_validImport = /^\s*(?:export\s+)?import\s+(?:<[^<>\r\n]+>|"[^"\r\n]+"|[:a-zA-Z_][\w.:]*)\s*;?\s*$/;

export async function addImport(sourceDoc?: SourceDocument): Promise<boolean | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        logger.alertError('No active text editor detected.');
        return;
    }

    const doc = sourceDoc ?? new SourceDocument(editor.document);
    const input = await vscode.window.showInputBox({
        prompt: 'Enter a module or header unit to import (e.g. <vector>, my.module, export import my.part)',
        placeHolder: '<format>',
        validateInput: value => {
            const candidate = value.trim();
            if (!candidate) {
                return 'Import target cannot be empty.';
            }
            const statement = candidate.startsWith('import ') || candidate.startsWith('export import ')
                    ? candidate
                    : `import ${candidate}`;
            return re_validImport.test(statement) ? undefined : 'Invalid C++ import statement.';
        }
    });

    if (!input) {
        return;
    }

    const trimmed = input.trim();
    let statement = trimmed.startsWith('import ') || trimmed.startsWith('export import ')
            ? trimmed
            : `import ${trimmed}`;
    if (!statement.endsWith(';')) {
        statement += ';';
    }

    const insertPos = doc.findPositionForNewImport();
    const eol = doc.endOfLine;
    const textToInsert = insertPos.line >= doc.lineCount
            ? eol + statement + eol
            : statement + eol;
    const targetPos = insertPos.line >= doc.lineCount
            ? doc.lineAt(doc.lineCount - 1).range.end
            : insertPos;
    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.insert(doc.uri, targetPos, textToInsert);
    return vscode.workspace.applyEdit(workspaceEdit);
}
