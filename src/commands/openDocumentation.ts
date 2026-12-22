import * as vscode from 'vscode';


const featuresUri = vscode.Uri.parse('https://github.com/himanvic/cmantic-modern#features-at-a-glance');
const readmeUri = vscode.Uri.parse('https://github.com/himanvic/cmantic-modern#readme');

export async function openDocumentation(codeActionKind?: vscode.CodeActionKind): Promise<boolean> {
    let targetUri = readmeUri;
    if (
        codeActionKind?.contains(vscode.CodeActionKind.Refactor)
        || codeActionKind?.contains(vscode.CodeActionKind.Source)
    ) {
        targetUri = featuresUri;
    }

    try {
        return await vscode.env.openExternal(targetUri);
    } catch {
        return false;
    }
}
