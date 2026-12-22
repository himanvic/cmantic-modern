import * as vscode from 'vscode';
import * as cfg from '../configuration';
import * as util from '../utility';
import SourceFile from '../SourceFile';
import SourceDocument from '../SourceDocument';
import SourceSymbol from '../SourceSymbol';
import CSymbol from '../CSymbol';
import { ProposedPosition } from '../ProposedPosition';
import { getMatchingHeaderSource, logger } from '../extension';


export const title = {
    matchingSourceFile: 'Move Definition to matching source file',
    outOfClass: 'Move Definition below class body',
    outOfStruct: 'Move Definition below struct body',
    intoClass: 'Move Definition into class',
    intoStruct: 'Move Definition into struct',
    intoOrOutOfClass: 'Move Definition into/out-of class body'
};

export const failure = {
    noActiveTextEditor: 'No active text editor detected.',
    noFunctionDefinition: 'No function definition detected.',
    noFunctionDeclaration: 'No declaration found for this function definition.',
    noMatchingSourceFile: 'No matching source file was found.',
    notCpp: 'Detected language is not C++, cannot operate on classes.',
    notMemberFunction: 'Function is not a class member function.',
    isTemplate: 'Function templates must be defined in the file that they are declared.',
    isClassTemplate: 'Class template member functions must be defined in the same file.',
    isConstexpr: 'Constexpr functions must be defined in the file that they are declared.',
    isConsteval: 'Consteval functions must be defined in the file that they are declared.',
    isInline: 'Inline functions must be defined in the file that they are declared.'
};

function sameFilePath(pathA: string, pathB: string): boolean {
    return process.platform === 'win32'
            ? pathA.toLowerCase() === pathB.toLowerCase()
            : pathA === pathB;
}

export async function moveDefinitionToMatchingSourceFile(
    definition?: CSymbol,
    targetUri?: vscode.Uri,
    declaration?: CSymbol
): Promise<boolean | undefined> {
    if (!definition || !targetUri) {
        // Command was called from the command-palette
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            logger.alertError(failure.noActiveTextEditor);
            return;
        }

        const sourceDoc = new SourceDocument(editor.document);

        const [matchingUri, symbol] = await Promise.all([
            getMatchingHeaderSource(sourceDoc.uri),
            sourceDoc.getSymbol(editor.selection.start)
        ]);

        if (!symbol?.isFunctionDefinition()) {
            logger.alertWarning(failure.noFunctionDefinition);
            return;
        } else if (!matchingUri) {
            logger.alertWarning(failure.noMatchingSourceFile);
            return;
        }

        definition = symbol;
        targetUri = matchingUri;

        const declarationLocation = await definition.findDeclaration();
        if (declarationLocation) {
            const declDoc = sameFilePath(declarationLocation.uri.fsPath, sourceDoc.uri.fsPath)
                    ? sourceDoc
                    : await SourceDocument.open(declarationLocation.uri);
            declaration = await declDoc.getSymbol(declarationLocation.range.start)
                    ?? await declDoc.getSymbol(declarationLocation.range.end);
        }
    }

    if (SourceFile.isHeader(definition.uri)) {
        if (definition.isInline()) {
            logger.alertWarning(failure.isInline);
            return;
        } else if (definition.isConstexpr()) {
            logger.alertWarning(failure.isConstexpr);
            return;
        } else if (definition.isConsteval()) {
            logger.alertWarning(failure.isConsteval);
            return;
        } else if (definition.hasUnspecializedTemplate()) {
            logger.alertWarning(
                    definition.parent?.hasUnspecializedTemplate() ? failure.isClassTemplate : failure.isTemplate);
            return;
        }
    }

    const targetDoc = await SourceDocument.open(targetUri);
    const position = (declaration !== undefined)
            ? await getNewPosition(targetDoc, declaration)
            : await getNewPosition(targetDoc, definition);

    const definitionText = util.normalizeLineEndings(
            await definition.getDefinitionForTargetPosition(targetDoc, position, declaration, true),
            targetDoc.endOfLine
    );
    const formattedDefinition = position.formatTextToInsert(definitionText, targetDoc);

    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.insert(targetDoc.uri, position, formattedDefinition);
    if (!declaration && SourceFile.isHeader(definition.uri)) {
        const newDeclaration = definition.newFunctionDeclaration();
        const replaceRange = cfg.alwaysMoveComments(definition.uri)
                ? definition.rangeWithComments
                : definition.fullRange;
        workspaceEdit.replace(definition.uri, replaceRange, newDeclaration);
    } else {
        const deletionRange = getDeletionRange(definition);
        workspaceEdit.delete(definition.uri, deletionRange);
    }
    return vscode.workspace.applyEdit(workspaceEdit);
}

export async function moveDefinitionIntoOrOutOfClass(
    definition?: CSymbol,
    classDoc?: SourceDocument,
    declaration?: CSymbol
): Promise<boolean | undefined> {
    if (!definition || !classDoc) {
        // Command was called from the command-palette
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            logger.alertError(failure.noActiveTextEditor);
            return;
        }

        const sourceDoc = new SourceDocument(editor.document);

        const [matchingUri, symbol] = await Promise.all([
            getMatchingHeaderSource(sourceDoc.uri),
            sourceDoc.getSymbol(editor.selection.start)
        ]);

        if (!symbol?.isFunctionDefinition()) {
            logger.alertWarning(failure.noFunctionDefinition);
            return;
        }
        definition = symbol;

        if (definition.parent?.isClassType()) {
            classDoc = sourceDoc;
        } else {
            const declarationLocation = await definition.findDeclaration();
            if (declarationLocation !== undefined
                    && (sameFilePath(declarationLocation.uri.fsPath, definition.uri.fsPath)
                    || (matchingUri !== undefined
                        && sameFilePath(declarationLocation.uri.fsPath, matchingUri.fsPath)))) {
                classDoc = sameFilePath(declarationLocation.uri.fsPath, sourceDoc.uri.fsPath)
                        ? sourceDoc
                        : await SourceDocument.open(declarationLocation.uri);
                declaration = await classDoc.getSymbol(declarationLocation.range.start)
                        ?? await classDoc.getSymbol(declarationLocation.range.end);
                if (!declaration?.parent?.isClassType()) {
                    declaration = undefined;
                }
            }

            if (declaration?.parent?.isClassType() === false || !classDoc) {
                const parentClass = await definition.getParentClass();
                if (parentClass) {
                    classDoc = parentClass.document;
                } else {
                    logger.alertWarning(failure.notMemberFunction);
                    return;
                }
            }
        }
    }

    if (definition.parent?.isClassType()) {
        const position = await getNewPosition(classDoc, definition);

        const definitionText = util.normalizeLineEndings(
                await definition.getDefinitionForTargetPosition(classDoc, position, declaration, true),
                classDoc.endOfLine
        );
        const formattedDefinition = position.formatTextToInsert(definitionText, classDoc);

        const workspaceEdit = new vscode.WorkspaceEdit();
        workspaceEdit.insert(classDoc.uri, position, formattedDefinition);
        const newDeclaration = definition.newFunctionDeclaration();
        const replaceRange = cfg.alwaysMoveComments(definition.uri)
                ? definition.rangeWithComments
                : definition.fullRange;
        workspaceEdit.replace(definition.uri, replaceRange, newDeclaration);
        return vscode.workspace.applyEdit(workspaceEdit);
    } else if (declaration) {
        const combinedDefinition = util.normalizeLineEndings(
                declaration.combineDefinition(definition),
                declaration.document.endOfLine
        );

        const workspaceEdit = new vscode.WorkspaceEdit();
        workspaceEdit.replace(declaration.uri, declaration.fullRange, combinedDefinition);
        const deletionRange = getDeletionRange(definition);
        workspaceEdit.delete(definition.uri, deletionRange);
        return vscode.workspace.applyEdit(workspaceEdit);
    } else {
        const parentClass = await definition.getParentClass();
        if (parentClass) {
            const access = await util.getMemberAccessFromUser();
            if (access === undefined) {
                // User cancelled the access specifier selection.
                return;
            }

            const position = await definition.document.findSmartPositionForFunctionDeclaration(
                    definition, parentClass.document, parentClass, access);

            const definitionText = util.normalizeLineEndings(
                    await definition.getDefinitionForTargetPosition(classDoc, position),
                    classDoc.endOfLine
            );
            let formattedDefinition = definitionText;
            if (!parentClass.positionHasAccess(position, access)) {
                formattedDefinition = util.accessSpecifierString(access) + classDoc.endOfLine + formattedDefinition;
            }
            formattedDefinition = position.formatTextToInsert(formattedDefinition, classDoc);

            const workspaceEdit = new vscode.WorkspaceEdit();
            workspaceEdit.insert(classDoc.uri, position, formattedDefinition);
            const deletionRange = getDeletionRange(definition);
            workspaceEdit.delete(definition.uri, deletionRange);
            return vscode.workspace.applyEdit(workspaceEdit);
        }
    }

    logger.alertWarning(failure.noFunctionDeclaration);
}

async function getNewPosition(targetDoc: SourceDocument, declaration?: SourceSymbol): Promise<ProposedPosition> {
    if (!declaration) {
        return targetDoc.findPositionForNewSymbol();
    }

    const declarationDoc = declaration instanceof CSymbol
            ? declaration.document
            : await SourceDocument.open(declaration.uri);
    return declarationDoc.findSmartPositionForFunctionDefinition(declaration, targetDoc);
}

function getDeletionRange(definition: CSymbol): vscode.Range {
    let deletionRange = definition.rangeWithComments;
    if (deletionRange.start.line > 0
            && definition.document.lineAt(deletionRange.start.line - 1).isEmptyOrWhitespace) {
        deletionRange = deletionRange.union(definition.document.lineAt(deletionRange.start.line - 1).range);
    }
    if (deletionRange.end.line < definition.document.lineCount - 1
            && definition.document.lineAt(deletionRange.end.line + 1).isEmptyOrWhitespace) {
        deletionRange = deletionRange.union(definition.document.lineAt(deletionRange.end.line + 1).range);
    }
    return deletionRange;
}
