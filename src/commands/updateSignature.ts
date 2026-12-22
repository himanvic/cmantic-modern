import * as vscode from 'vscode';
import * as parse from '../parsing';
import * as util from '../utility';
import SourceDocument from '../SourceDocument';
import CSymbol from '../CSymbol';
import FunctionSignature from '../FunctionSignature';
import { logger } from '../extension';
import { Parameter, ParameterList } from '../ParameterList';


export async function updateSignature(
    currentFunction: CSymbol,
    previousSig: FunctionSignature,
    sourceDoc: SourceDocument,
    linkedLocation: vscode.Location
): Promise<boolean | undefined> {
    const sameDocument = process.platform === 'win32'
            ? linkedLocation.uri.fsPath.toLowerCase() === sourceDoc.uri.fsPath.toLowerCase()
            : linkedLocation.uri.fsPath === sourceDoc.uri.fsPath;
    const linkedDoc = sameDocument
            ? sourceDoc
            : await SourceDocument.open(linkedLocation.uri);
    const linkedFunction = await linkedDoc.getSymbol(linkedLocation.range.start)
            ?? await linkedDoc.getSymbol(linkedLocation.range.end);

    if (currentFunction.isFunctionDeclaration()) {
        if (!linkedFunction?.isFunctionDefinition() || linkedFunction.name !== currentFunction.name) {
            logger.alertError('The linked definition could not be found.');
            return;
        }
    } else {
        if (!linkedFunction?.isFunctionDeclaration() || linkedFunction.name !== currentFunction.name) {
            logger.alertError('The linked declaration could not be found.');
            return;
        }
    }

    const currentSig = new FunctionSignature(currentFunction);
    const linkedSig = new FunctionSignature(linkedFunction);

    const workspaceEdit = new vscode.WorkspaceEdit();

    updateParameters(currentSig, previousSig, sourceDoc, linkedSig, linkedDoc, workspaceEdit);
    updateReturnType(currentSig, linkedSig, linkedDoc, workspaceEdit);
    updateSpecifiers(currentSig, linkedSig, linkedDoc, workspaceEdit);

    return vscode.workspace.applyEdit(workspaceEdit);
}

function updateParameters(
    currentSig: FunctionSignature,
    previousSig: FunctionSignature,
    sourceDoc: SourceDocument,
    linkedSig: FunctionSignature,
    linkedDoc: SourceDocument,
    workspaceEdit: vscode.WorkspaceEdit
): void {
    if (currentSig.parameters.typesAreEqual(previousSig.parameters)) {
        return;
    }

    if (someAreMissingNames(currentSig.parameters) && linkedSig.parameters.length !== 0 && linkedSig.isDefinition) {
        let parametersText = '';
        const diff = linkedSig.parameters.range.start.character - currentSig.parameters.range.start.character;
        const eol = linkedDoc.endOfLine;
        const usedLinkedIndices = new Set<number>();
        let lastPos: vscode.Position | undefined;

        for (let i = 0; i < currentSig.parameters.length; ++i) {
            const parameter = currentSig.parameters[i];
            if (!lastPos) {
                lastPos = parameter.range.end;
            } else if (parameter.range.start.line > lastPos.line) {
                parametersText += ',' + eol + ' '.repeat(Math.max(0, parameter.range.start.character + diff));
            } else {
                parametersText += ', ';
            }
            parametersText += constructParameter(parameter, i, linkedSig.parameters, usedLinkedIndices);
            lastPos = parameter.range.end;
        }

        workspaceEdit.replace(linkedDoc.uri, linkedSig.parameters.range, parametersText);
        return;
    }

    if (hasDefaultValues(linkedSig.parameters)) {
        const usedLinkedIndices = new Set<number>();
        const parameters = currentSig.parameters.map((parameter, index) => {
            return parameter.text + getDefaultInitializer(parameter, index, linkedSig.parameters, usedLinkedIndices);
        });

        let parametersText = '';
        if (!currentSig.parameters.range.isSingleLine) {
            const diff = linkedSig.parameters.range.start.character - currentSig.parameters.range.start.character;
            const eol = linkedDoc.endOfLine;
            let lastPos: vscode.Position | undefined;

            for (let i = 0; i < parameters.length; ++i) {
                if (!lastPos) {
                    lastPos = currentSig.parameters[i].range.end;
                } else if (currentSig.parameters[i].range.start.line > lastPos.line) {
                    parametersText += ',' + eol
                            + ' '.repeat(Math.max(0, currentSig.parameters[i].range.start.character + diff));
                } else {
                    parametersText += ', ';
                }
                parametersText += parameters[i];
                lastPos = currentSig.parameters[i].range.end;
            }
        } else {
            parametersText = parameters.join(', ');
        }

        workspaceEdit.replace(linkedDoc.uri, linkedSig.parameters.range, parametersText);
        return;
    }

    let parametersText = hasDefaultValues(currentSig.parameters)
            ? parse.stripDefaultValues(sourceDoc.getText(currentSig.parameters.range))
            : sourceDoc.getText(currentSig.parameters.range);

    parametersText = util.normalizeLineEndings(parametersText, '\n');

    if (!currentSig.parameters.range.isSingleLine) {
        const diff = linkedSig.parameters.range.start.character - currentSig.parameters.range.start.character;
        if (diff > 0) {
            parametersText = parametersText.replace(/\n/g, '\n' + ' '.repeat(diff));
        } else if (diff < 0) {
            parametersText = parametersText.replace(new RegExp('\\n' + ' '.repeat(-diff), 'g'), '\n');
        }
    }

    parametersText = util.normalizeLineEndings(parametersText, linkedDoc.endOfLine);
    workspaceEdit.replace(linkedDoc.uri, linkedSig.parameters.range, parametersText);
}

function someAreMissingNames(parameters: ParameterList): boolean {
    return parameters.some(parameter => parameter.name.length === 0);
}

function hasDefaultValues(parameters: ParameterList): boolean {
    return parameters.some(parameter => parameter.defaultValue.length !== 0);
}

function constructParameter(
    parameter: Parameter,
    index: number,
    linkedParameters: ParameterList,
    usedLinkedIndices: Set<number>
): string {
    if (parameter.name.length !== 0) {
        return parameter.withName();
    }

    const positional = linkedParameters[index];
    if (positional && !usedLinkedIndices.has(index) && positional.normalizedType === parameter.normalizedType) {
        usedLinkedIndices.add(index);
        return parameter.withName(positional.name);
    }

    const matchedIndex = linkedParameters.findIndex((linkedParameter, i) => {
        return !usedLinkedIndices.has(i) && linkedParameter.normalizedType === parameter.normalizedType;
    });
    if (matchedIndex !== -1) {
        usedLinkedIndices.add(matchedIndex);
        return parameter.withName(linkedParameters[matchedIndex].name);
    }

    return parameter.withName('');
}

function getDefaultInitializer(
    parameter: Parameter,
    index: number,
    linkedParameters: ParameterList,
    usedLinkedIndices: Set<number>
): string {
    let matchedIndex = -1;
    if (parameter.name.length !== 0) {
        matchedIndex = linkedParameters.findIndex((linkedParam, i) => {
            return !usedLinkedIndices.has(i) && linkedParam.name === parameter.name;
        });
    } else {
        const positional = linkedParameters[index];
        if (positional && !usedLinkedIndices.has(index) && positional.normalizedType === parameter.normalizedType) {
            matchedIndex = index;
        } else {
            matchedIndex = linkedParameters.findIndex((linkedParam, i) => {
                return !usedLinkedIndices.has(i) && linkedParam.normalizedType === parameter.normalizedType;
            });
        }
    }

    if (matchedIndex !== -1) {
        usedLinkedIndices.add(matchedIndex);
        const linkedParameter = linkedParameters[matchedIndex];
        return linkedParameter.defaultValue ? ' = ' + linkedParameter.defaultValue : '';
    }

    return '';
}

function updateReturnType(
    currentSig: FunctionSignature,
    linkedSig: FunctionSignature,
    linkedDoc: SourceDocument,
    workspaceEdit: vscode.WorkspaceEdit
): void {
    if (currentSig.normalizedReturnType === linkedSig.normalizedReturnType) {
        return;
    }

    const trimmedReturnType = currentSig.returnType.trim();
    const nextCharEnd = linkedSig.returnTypeRange.end.translate(0, 1);
    const nextChar = linkedDoc.getText(new vscode.Range(linkedSig.returnTypeRange.end, nextCharEnd));
    const newReturnType = /^[\w\d_]/.test(nextChar) && /[\w\d_][^\w\d_\s]*$/.test(trimmedReturnType)
            ? trimmedReturnType + ' '
            : trimmedReturnType;

    workspaceEdit.replace(linkedDoc.uri, linkedSig.returnTypeRange, newReturnType);
}

function updateSpecifiers(
    currentSig: FunctionSignature,
    linkedSig: FunctionSignature,
    linkedDoc: SourceDocument,
    workspaceEdit: vscode.WorkspaceEdit
): void {
    const declaration = parse.maskComments(linkedDoc.getText(linkedSig.range), true);
    const startOffset = linkedDoc.offsetAt(linkedSig.range.start);

    function removeLeadingSpecifier(re_specifier: RegExp): void {
        const match = declaration.match(re_specifier);
        if (match?.index !== undefined) {
            const matchOffset = startOffset + match.index;
            const range = linkedDoc.rangeAt(matchOffset, matchOffset + match[0].length);

            workspaceEdit.replace(linkedDoc.uri, range, '');
        }
    }

    if (currentSig.isConstexpr && !linkedSig.isConstexpr) {
        workspaceEdit.insert(linkedDoc.uri, linkedSig.range.start, 'constexpr ');
    } else if (!currentSig.isConstexpr && linkedSig.isConstexpr) {
        removeLeadingSpecifier(/\bconstexpr\b[ \t]*/);
    }

    if (currentSig.isConsteval && !linkedSig.isConsteval) {
        workspaceEdit.insert(linkedDoc.uri, linkedSig.range.start, 'consteval ');
    } else if (!currentSig.isConsteval && linkedSig.isConsteval) {
        removeLeadingSpecifier(/\bconsteval\b[ \t]*/);
    }

    const originalTrailingSpecifiers = linkedDoc.getText(linkedSig.trailingSpecifierRange);
    let trailingSpecifiers = originalTrailingSpecifiers;
    let maskedSpecifiers = parse.maskComments(trailingSpecifiers, true);
    maskedSpecifiers = parse.maskRawStringLiterals(maskedSpecifiers, true);
    maskedSpecifiers = parse.maskQuotes(maskedSpecifiers, true);
    maskedSpecifiers = parse.maskAttributes(maskedSpecifiers, true);
    maskedSpecifiers = parse.maskParentheses(maskedSpecifiers, true);

    if (currentSig.isConst && !linkedSig.isConst) {
        const leadingSpace = trailingSpecifiers.length === 0 || !/^\s/.test(trailingSpecifiers) ? ' ' : '';
        const specifier = /^[\w\d_]/.test(trailingSpecifiers) ? leadingSpace + 'const ' : leadingSpace + 'const';
        trailingSpecifiers = specifier + trailingSpecifiers;
        maskedSpecifiers = specifier + maskedSpecifiers;
    } else if (!currentSig.isConst && linkedSig.isConst) {
        const match = maskedSpecifiers.match(/(?<!\n)[ \t]*\bconst\b/);
        if (match?.index !== undefined) {
            trailingSpecifiers = trailingSpecifiers.slice(0, match.index)
                    + trailingSpecifiers.slice(match.index + match[0].length);
            maskedSpecifiers = maskedSpecifiers.slice(0, match.index)
                    + maskedSpecifiers.slice(match.index + match[0].length);
        }
    }

    if (currentSig.isVolatile && !linkedSig.isVolatile) {
        const leadingSpace = trailingSpecifiers.length === 0 || !/^\s/.test(trailingSpecifiers) ? ' ' : '';
        const specifier = /^[\w\d_]/.test(trailingSpecifiers) ? leadingSpace + 'volatile ' : leadingSpace + 'volatile';
        trailingSpecifiers = specifier + trailingSpecifiers;
        maskedSpecifiers = specifier + maskedSpecifiers;
    } else if (!currentSig.isVolatile && linkedSig.isVolatile) {
        const match = maskedSpecifiers.match(/(?<!\n)[ \t]*\bvolatile\b/);
        if (match?.index !== undefined) {
            trailingSpecifiers = trailingSpecifiers.slice(0, match.index)
                    + trailingSpecifiers.slice(match.index + match[0].length);
            maskedSpecifiers = maskedSpecifiers.slice(0, match.index)
                    + maskedSpecifiers.slice(match.index + match[0].length);
        }
    }

    if (currentSig.refQualifier !== linkedSig.refQualifier) {
        if (linkedSig.refQualifier.length !== 0) {
            const refIndex = maskedSpecifiers.indexOf(linkedSig.refQualifier);
            if (refIndex !== -1) {
                let replaceStart = refIndex;
                if (currentSig.refQualifier.length === 0) {
                    const leadingSpaces = maskedSpecifiers.slice(0, refIndex).match(/[ \t]+$/);
                    if (leadingSpaces) {
                        replaceStart -= leadingSpaces[0].length;
                    }
                }
                const replaceEnd = refIndex + linkedSig.refQualifier.length;
                trailingSpecifiers = trailingSpecifiers.slice(0, replaceStart)
                        + currentSig.refQualifier + trailingSpecifiers.slice(replaceEnd);
                maskedSpecifiers = maskedSpecifiers.slice(0, replaceStart)
                        + currentSig.refQualifier + maskedSpecifiers.slice(replaceEnd);
            }
        } else {
            const match = maskedSpecifiers.match(/^[\s\/\*]*(const|volatile)([\s\/\*]*(const|volatile))?/);
            if (match) {
                trailingSpecifiers = trailingSpecifiers.slice(0, match[0].length)
                        + ' ' + currentSig.refQualifier + trailingSpecifiers.slice(match[0].length);
                maskedSpecifiers = match[0] + ' ' + currentSig.refQualifier + maskedSpecifiers.slice(match[0].length);
            } else {
                trailingSpecifiers = ' ' + currentSig.refQualifier + trailingSpecifiers;
                maskedSpecifiers = ' ' + currentSig.refQualifier + maskedSpecifiers;
            }
        }
    }

    if (currentSig.normalizedNoexcept !== linkedSig.normalizedNoexcept) {
        if (linkedSig.normalizedNoexcept.length === 0) {
            const virtSpecifierMatch = maskedSpecifiers.match(/[ \t]*\b(override|final)\b/);
            if (virtSpecifierMatch?.index !== undefined) {
                const before = trailingSpecifiers.slice(0, virtSpecifierMatch.index);
                const prefix = before.length === 0 || /\S$/.test(before) ? ' ' : '';
                trailingSpecifiers = before + prefix + currentSig.noexcept
                        + trailingSpecifiers.slice(virtSpecifierMatch.index);
            } else {
                const trailingWsMatch = trailingSpecifiers.match(/\s*$/);
                const insertPos = trailingWsMatch?.index ?? trailingSpecifiers.length;
                const before = trailingSpecifiers.slice(0, insertPos);
                const prefix = before.length === 0 || /\S$/.test(before) ? ' ' : '';
                trailingSpecifiers = before + prefix + currentSig.noexcept + trailingSpecifiers.slice(insertPos);
            }
        } else {
            const match = maskedSpecifiers.match(/(?<!\n)([ \t]*)\bnoexcept\b(\s*\(\s*\))?/);
            if (match?.index !== undefined) {
                const keepSpace = currentSig.noexcept.length > 0 ? match[1] : '';
                trailingSpecifiers = trailingSpecifiers.slice(0, match.index)
                        + keepSpace + currentSig.noexcept
                        + trailingSpecifiers.slice(match.index + match[0].length);
            }
        }
    }

    if (trailingSpecifiers !== originalTrailingSpecifiers) {
        workspaceEdit.replace(linkedDoc.uri, linkedSig.trailingSpecifierRange, trailingSpecifiers);
    }
}
