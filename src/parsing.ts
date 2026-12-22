import * as vscode from 'vscode';
import * as xregexp from 'xregexp';
import CSymbol from './CSymbol';
import SubSymbol from './SubSymbol';
import { logger } from './extension';


type TextReplacer = (match: string) => string;

export function masker(match: string): string {
    return match.replace(/[^\r\n]/g, ' ');
}

const re_matchRecursiveError = /^Unbalanced (left|right) delimiter found in string at position (\d+)$/;

/**
 * Performs a balanced mask of text between left and right, accounting for depth.
 * Should only be used with single characters.
 */
function maskBalanced(text: string, left: string, right: string, keepEnclosingChars: boolean): string {
    try {
        xregexp.matchRecursive(text, left, right, 'gm', {
            valueNames: ['outer', 'left', 'inner', 'right'],
            escapeChar: '\\'
        }).forEach(match => {
            if (match.name === 'inner') {
                if (keepEnclosingChars) {
                    text = text.substring(0, match.start) + masker(match.value) + text.substring(match.end);
                } else {
                    text = text.substring(0, match.start - 1)
                            + ' ' + masker(match.value) + ' '
                            + text.substring(match.end + 1);
                }
            }
        });
    } catch (error) {
        if (error instanceof Error) {
            const unbalancedIndexMatch = error.message.match(re_matchRecursiveError);
            if (unbalancedIndexMatch !== null) {
                const unbalancedIndex: number = +unbalancedIndexMatch[2];
                if (unbalancedIndex < text.length) {
                    // There is an unbalanced delimiter, so we mask it and try again.
                    let maskedText = text.substring(0, unbalancedIndex) + ' ';
                    if (unbalancedIndex !== text.length - 1) {
                        maskedText += text.substring(unbalancedIndex + 1);
                    }
                    return maskBalanced(maskedText, left, right, keepEnclosingChars);
                }
            }

            logger.alertError(`Unknown parsing error: ${error.message}`);
        } else {
            logger.alertError('Unknown parsing error');
        }

        throw error;
    }

    return text;
}

const re_commentsAndLiterals =
        /R"([^\s()\\]*)\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\\r\n])*"|(?:u8(?=')|(?<![0-9a-fA-F]))'(?:\\[\s\S]|[^'\\\r\n])*'|(\/\/[^\r\n]*)|(\/\*[\s\S]*?\*\/)/g;

export function maskComments(text: string, keepEnclosingChars = true): string {
    return replaceComments(text, keepEnclosingChars, masker);
}

export function removeComments(text: string): string {
    return replaceComments(text, false, () => '');
}

function replaceComments(text: string, keepEnclosingChars: boolean, replacer: TextReplacer): string {
    return text.replace(
            re_commentsAndLiterals,
            (match: string, _rawDelim?: string, lineComment?: string, blockComment?: string): string => {
                if (lineComment !== undefined) {
                    return keepEnclosingChars ? '//' + replacer(lineComment.slice(2)) : replacer(lineComment);
                }
                if (blockComment !== undefined) {
                    return keepEnclosingChars
                            ? '/*' + replacer(blockComment.slice(2, -2)) + '*/'
                            : replacer(blockComment);
                }
                return match;
            }
    );
}

const re_rawStringLiteral = /R"([^\s()\\]*)\([\s\S]*?\)\1"/g;

export function maskRawStringLiterals(text: string, keepEnclosingChars = true): string {
    return text.replace(re_rawStringLiteral, (match: string): string => {
        if (!keepEnclosingChars) {
            return masker(match);
        }
        return 'R"' + masker(match.slice(2, -1)) + '"';
    });
}

const re_stringOrCharLiteral =
        /(?:u8(?=')|(?<![0-9a-fA-F]))'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"/g;

export function maskQuotes(text: string, keepEnclosingChars = true): string {
    return text.replace(re_stringOrCharLiteral, (match: string): string => {
        if (!keepEnclosingChars) {
            return masker(match);
        }
        const quoteIndex = match.startsWith('u8') ? 2 : 0;
        const quoteChar = match[quoteIndex];
        return match.slice(0, quoteIndex) + quoteChar + masker(match.slice(quoteIndex + 1, -1)) + quoteChar;
    });
}

export function maskAttributes(text: string, keepEnclosingChars = true): string {
    return replaceAttributes(text, keepEnclosingChars, masker);
}

export function removeAttributes(text: string): string {
    return replaceAttributes(text, false, () => '');
}

function replaceAttributes(text: string, keepEnclosingChars: boolean, replacer: TextReplacer): string {
    return text.replace(/\[\[[\s\S]*?\]\]/g, (match: string): string => {
        return keepEnclosingChars ? '[[' + replacer(match.slice(2, -2)) + ']]' : replacer(match);
    });
}

export function maskNonSourceText(text: string, keepAttributeBrackets = true): string {
    text = maskComments(text, false);
    text = maskRawStringLiterals(text);
    text = maskQuotes(text);
    return maskAttributes(text, keepAttributeBrackets);
}

export function maskParentheses(text: string, keepEnclosingChars = true): string {
    return maskBalanced(text, '\\(', '\\)', keepEnclosingChars);
}

export function maskBraces(text: string, keepEnclosingChars = true): string {
    return maskBalanced(text, '{', '}', keepEnclosingChars);
}

export function maskBrackets(text: string, keepEnclosingChars = true): string {
    return maskBalanced(text, '\\[', '\\]', keepEnclosingChars);
}

export function maskAngleBrackets(text: string, keepEnclosingChars = true): string {
    return maskBalanced(text, '\\<', '\\>', keepEnclosingChars);
}

export function maskComparisonOperators(text: string): string {
    return text.replace(/<=>|[^\w\d_\s]=(?!=)/g, masker);
}

/**
 * Masks C++26 splice expressions `[: ... :]` (including nested splices)
 * so they do not interfere with bracket/attribute parsing.
 */
export function maskSplices(text: string): string {
    const chars = text.split('');
    const stack: number[] = [];
    for (let i = 0; i < chars.length - 1; ++i) {
        if (chars[i] === '[' && chars[i + 1] === ':') {
            stack.push(i);
            ++i;
        } else if (chars[i] === ':' && chars[i + 1] === ']' && stack.length > 0) {
            const start = stack.pop()!;
            for (let j = start; j <= i + 1; ++j) {
                if (chars[j] !== '\r' && chars[j] !== '\n') {
                    chars[j] = ' ';
                }
            }
            ++i;
        }
    }
    return chars.join('');
}

/**
 * Masks C++26 contract specifiers (`pre(...)`, `post(...)`, `contract_assert(...)`),
 * ignoring parentheses inside strings and comments.
 */
export function maskContracts(text: string): string {
    const nonSourceMasked = maskNonSourceText(text);
    const re_contract = /\b(?:pre|post|contract_assert)\s*\(/g;
    let result = text;
    let match: RegExpExecArray | null;
    while ((match = re_contract.exec(nonSourceMasked)) !== null) {
        const start = match.index;
        let depth = 1;
        let i = start + match[0].length;
        while (i < nonSourceMasked.length && depth > 0) {
            if (nonSourceMasked[i] === '(') {
                depth++;
            } else if (nonSourceMasked[i] === ')') {
                depth--;
            }
            i++;
        }
        result = result.slice(0, start) + masker(result.slice(start, i)) + result.slice(i);
        re_contract.lastIndex = i;
    }
    return result;
}

/**
 * Masks C++26 static reflection operator `^^` so it does not confuse type/token extraction.
 */
export function maskReflectionOperators(text: string): string {
    return text.replace(/\^\^/g, '  ');
}

/**
 * Removes all whitespace except for whitespace that exists between 2 adjacent word boundaries,
 * and normalizes that whitespace to be single spaces.
 */
export function normalizeWhitespace(text: string): string {
    return text.replace(/\b\s+\B|\B\s+\b|\B\s+\B/g, '').replace(/\s+/g, ' ');
}

export function normalizeSourceText(sourceText: string): string {
    sourceText = removeComments(sourceText);
    sourceText = removeAttributes(sourceText);
    return normalizeWhitespace(sourceText);
}

/**
 * DocumentSymbol.range doesn't always include the final semi-colon, so this finds the end of the last semi-colon.
 */
export function getEndOfStatement(document: vscode.TextDocument, position: vscode.Position): vscode.Position {
    let lastEnd = position;
    let lineIndex = position.line;
    let charIndex = position.character;
    while (lineIndex < document.lineCount) {
        const lineText = document.lineAt(lineIndex).text;
        while (charIndex < lineText.length) {
            const ch = lineText[charIndex];
            if (ch === ';') {
                lastEnd = new vscode.Position(lineIndex, charIndex + 1);
            } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
                return lastEnd;
            }
            ++charIndex;
        }
        ++lineIndex;
        charIndex = 0;
    }
    return lastEnd;
}

export function getRangeOfSymbolName(symbol: CSymbol | SubSymbol): vscode.Range {
    if (symbol.document.getText(symbol.selectionRange) === symbol.name
            || symbol.selectionRange.isEqual(symbol.range)) {
        return symbol.selectionRange;
    }

    const operatorMatch = symbol.name.match(/(?<=^operator\s*)(?:\(\s*\)|\[\s*\]|\S+)/);
    if (operatorMatch) {
        const nameToEndText = symbol.document.getText(new vscode.Range(symbol.selectionRange.start, symbol.range.end));
        const indexOfOperator = nameToEndText.indexOf(operatorMatch[0], 8);
        if (indexOfOperator !== -1) {
            const nameStartOffset = symbol.document.offsetAt(symbol.selectionRange.start);
            const nameEndOffset = nameStartOffset + indexOfOperator + operatorMatch[0].length;
            return symbol.document.rangeAt(nameStartOffset, nameEndOffset);
        }
    }

    const nameEnd = symbol.selectionRange.start.translate(0, symbol.name.length);
    return symbol.selectionRange.with(symbol.selectionRange.start, nameEnd);
}

export function getIndentationRegExp(symbol: CSymbol): RegExp {
    const line = symbol.document.lineAt(symbol.trueStart);
    const indentation = line.text.substring(0, line.firstNonWhitespaceCharacterIndex);
    return new RegExp('^' + indentation, 'gm');
}

export function stripDefaultValues(parameters: string): string {
    // Mask anything that might contain commas or equals-signs.
    let maskedParameters = maskNonSourceText(parameters);
    maskedParameters = maskParentheses(maskedParameters);
    maskedParameters = maskAngleBrackets(maskedParameters);
    maskedParameters = maskBraces(maskedParameters);
    maskedParameters = maskBrackets(maskedParameters);
    maskedParameters = maskComparisonOperators(maskedParameters);

    const splitParameters = maskedParameters.split(',');
    let strippedParameters = '';
    let charPos = 0;
    for (const parameter of splitParameters) {
        if (parameter.includes('=')) {
            strippedParameters += parameters.substring(charPos, charPos + parameter.indexOf('=')).trimEnd() + ',';
        } else {
            strippedParameters += parameters.substring(charPos, charPos + parameter.length) + ',';
        }
        charPos += parameter.length + 1;
    }

    return strippedParameters.slice(0, -1);
}

const re_typeQualifierOrModifier = /^(const|volatile|signed|unsigned|short|long|struct|class|enum|union|typename)$/;
const re_nonTypeSpecifier =
        /^(static|inline|virtual|explicit|friend|extern|constexpr|consteval|constinit|mutable|thread_local|register|template|concept|requires|co_await|co_yield|co_return)$/;

export function getLeadingReturnType(leadingText: string): string {
    const maskedLeadingText = maskParentheses(maskAngleBrackets(maskNonSourceText(leadingText)));

    const identifierMatches: RegExpMatchArray[] = [];
    for (const match of maskedLeadingText.matchAll(/\b[\w_][\w\d_]*\b(\s*::\s*[\w_][\w\d_]*\b)*/g)) {
        identifierMatches.push(match);
    }

    let startOfType: number | undefined;
    let isConstrainedAuto = false;
    for (let i = identifierMatches.length - 1; i >= 0; --i) {
        const token = identifierMatches[i][0];
        if (startOfType === undefined) {
            if (token !== 'const' && token !== 'volatile') {
                startOfType = identifierMatches[i].index;
                isConstrainedAuto = token === 'auto';
            }
        } else if (re_typeQualifierOrModifier.test(token)) {
            startOfType = identifierMatches[i].index;
        } else if (isConstrainedAuto && !re_nonTypeSpecifier.test(token)) {
            startOfType = identifierMatches[i].index;
            isConstrainedAuto = false;
        } else {
            break;
        }
    }

    return leadingText.slice(startOfType);
}

const re_trailingReturnTypeFragments =
        /\b[\w_][\w\d_]*\b(\s*::\s*[\w_][\w\d_]*\b)*(\s*<\s*>)?(\s*\(\s*\)){0,2}|&{1,2}|\*{1,}/g;
const re_constVolatileRefPtr = /^(const|volatile|&{1,2}|\*{1,})$/;
const re_trailingTypeModifier = /^(signed|unsigned|short|long|int|char|double)$/;

export function getTrailingReturnType(trailingText: string): string {
    let maskedTrailingText = maskReflectionOperators(maskSplices(maskNonSourceText(trailingText)));
    maskedTrailingText = maskAngleBrackets(maskParentheses(maskedTrailingText));
    const stopIndex = maskedTrailingText.search(/\brequires\b|\b(?:pre|post)\s*\(|=/);
    if (stopIndex !== -1) {
        maskedTrailingText = maskedTrailingText.slice(0, stopIndex);
    }

    let endOfType: number | undefined;
    for (const match of maskedTrailingText.matchAll(re_trailingReturnTypeFragments)) {
        const token = match[0];
        if (endOfType === undefined) {
            if (!re_constVolatileRefPtr.test(token)) {
                endOfType = match.index !== undefined ? match.index + token.length : undefined;
            }
        } else if (re_constVolatileRefPtr.test(token) || re_trailingTypeModifier.test(token)) {
            endOfType = match.index !== undefined ? match.index + token.length : undefined;
        } else {
            break;
        }
    }

    return trailingText.slice(0, endOfType);
}

const re_primitiveTypes =
        /\b(void|bool|char|wchar_t|char8_t|char16_t|char32_t|int|short|long|signed|unsigned|float|double)\b/;

export function matchesPrimitiveType(text: string): boolean {
    return !(text.includes('<') && text.includes('>')) && re_primitiveTypes.test(text);
}
