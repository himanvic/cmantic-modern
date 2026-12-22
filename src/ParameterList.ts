import * as vscode from 'vscode';
import * as parse from './parsing';
import * as util from './utility';


const typeKeywords = new Set([
    'auto', 'bool', 'char', 'char8_t', 'char16_t', 'char32_t', 'const',
    'double', 'float', 'int', 'long', 'restrict', '__restrict', '__restrict__',
    'short', 'signed', 'unsigned', 'void', 'volatile', 'wchar_t'
]);

const re_qualifiersOnly =
    /^(?:(?:const|volatile|restrict|__restrict|__restrict__|register|this|struct|class|union|enum|typename)\s+)*(?:const|volatile|restrict|__restrict|__restrict__|register|this|struct|class|union|enum|typename)\s*$/;

const re_variadicParam = /(?:^|,)\s*\.\.\.\s*$/;

export interface Parameter {
    readonly text: string;
    readonly type: string;
    readonly normalizedType: string;
    readonly name: string;
    readonly defaultValue: string;
    readonly isExplicitObjectParameter: boolean;
    readonly range: vscode.Range;
    isEqual(other: Parameter): boolean;
    withName(name?: string): string;
}

export interface ParameterList extends ReadonlyArray<Parameter> {
    readonly range: vscode.Range;
    isEqual(other: ParameterList): boolean;
    isReordered(other: ParameterList): boolean;
    typesAreEqual(other: ParameterList): boolean;
    typesAreReordered(other: ParameterList): boolean;
}

export function parseParameterList(document: vscode.TextDocument, range: vscode.Range): ParameterList {
    const rawParameters = document.getText(range);
    const partiallyMaskedParameters = parse.maskNonSourceText(rawParameters, false);
    // Mask anything that might contain commas or equals-signs.
    let fullyMaskedParameters = parse.maskParentheses(partiallyMaskedParameters);
    fullyMaskedParameters = parse.maskAngleBrackets(fullyMaskedParameters);
    fullyMaskedParameters = parse.maskBraces(fullyMaskedParameters);
    fullyMaskedParameters = parse.maskBrackets(fullyMaskedParameters);
    fullyMaskedParameters = parse.maskComparisonOperators(fullyMaskedParameters);

    const startOffset = document.offsetAt(range.start);

    const variadicParamStartIndex = fullyMaskedParameters.search(re_variadicParam);
    const variadicEllipsisIndex = variadicParamStartIndex !== -1
            ? fullyMaskedParameters.indexOf('...', variadicParamStartIndex)
            : -1;
    if (variadicParamStartIndex !== -1) {
        fullyMaskedParameters = fullyMaskedParameters.slice(0, variadicParamStartIndex);
    }

    const parameterList = new _ParameterList(range);
    for (const match of fullyMaskedParameters.matchAll(/(?<=^|,)(\s*)([^,]+)(?=,|$)/g)) {
        if (match.index !== undefined && !/^\s*$/.test(match[2])) {
            const index = match.index + match[1].length;
            const fullyMaskedParameter = match[2].trimEnd();
            const partiallyMaskedParameter = partiallyMaskedParameters.slice(
                index,
                index + fullyMaskedParameter.length
            );
            const rawParameter = rawParameters.slice(index, index + fullyMaskedParameter.length);
            parameterList.push(
                parseParameter(
                    rawParameter,
                    partiallyMaskedParameter,
                    fullyMaskedParameter,
                    startOffset + index,
                    document
                )
            );
        }
    }

    if (variadicEllipsisIndex !== -1) {
        const variadicStart = document.positionAt(startOffset + variadicEllipsisIndex);
        const variadicEnd = document.positionAt(startOffset + variadicEllipsisIndex + 3);
        const variadicRange = new vscode.Range(variadicStart, variadicEnd);
        parameterList.push(new _Parameter('...', '...', 0, '', '', variadicRange));
    }

    return parameterList;
}

function parseParameter(
    rawParameter: string,
    partiallyMaskedParameter: string,
    fullyMaskedParameter: string,
    startOffset: number,
    document: vscode.TextDocument
): Parameter {
    const defaultValueMatch = fullyMaskedParameter.match(/(\s*=\s*)(.+)$/);
    const defaultValue = defaultValueMatch?.index !== undefined
            ? rawParameter.slice(
                defaultValueMatch.index + defaultValueMatch[1].length,
                defaultValueMatch.index + defaultValueMatch[1].length + defaultValueMatch[2].trimEnd().length
            )
            : '';

    const parameter = partiallyMaskedParameter.slice(0, defaultValueMatch?.index);
    const maskedParameter = fullyMaskedParameter.slice(0, parameter.length);

    const start = document.positionAt(startOffset);
    const end = document.positionAt(rawParameter.length + startOffset);
    const range = new vscode.Range(start, end);

       const nameMatch = maskedParameter.match(/(?<=[\s\S])\s*(\b[\w_][\w\d_]*)((?:\s*\[\s*\])+)?$/);

    if (nameMatch) {
        const parameterType = parameter.slice(0, -nameMatch[0].length);
        const trimmedType = parameterType.trimEnd();
        if (trimmedType.length !== 0
                && !trimmedType.endsWith('::')
                && !typeKeywords.has(nameMatch[1])
                && !re_qualifiersOnly.test(trimmedType)) {
            return new _Parameter(
                rawParameter,
                parameterType + (nameMatch[2] ? parameter.slice(-nameMatch[2].length) : ''),
                parameterType.length,
                nameMatch[1],
                defaultValue,
                range
            );
        }
    } else {
        const nestedDeclaratorIndex = maskedParameter.search(
            /\(\s*\)(?:\s*\(\s*\)(?:\s*(?:const|volatile|noexcept\b(?:\s*\(\s*\))?|&&?))*|(?:\s*\[\s*\])+)$/
        );
        if (nestedDeclaratorIndex !== -1) {
            const deepestRightParen = parameter.indexOf(')', nestedDeclaratorIndex);
            if (deepestRightParen !== -1) {
                const trimmedParameter = parameter.slice(0, deepestRightParen);
                const nestedNameMatch = trimmedParameter.match(/\b[\w_][\w\d_]*(?=\s*$)/);
                if (nestedNameMatch?.index !== undefined && !typeKeywords.has(nestedNameMatch[0])) {
                    const beforeNestedName = trimmedParameter.slice(0, nestedNameMatch.index).trimEnd();
                    if (!beforeNestedName.endsWith('::')) {
                        const parameterType = trimmedParameter.slice(0, nestedNameMatch.index)
                                + trimmedParameter.slice(nestedNameMatch.index + nestedNameMatch[0].length)
                                + parameter.slice(deepestRightParen);
                        return new _Parameter(
                            rawParameter,
                            parameterType,
                            nestedNameMatch.index,
                            nestedNameMatch[0],
                            defaultValue,
                            range
                        );
                    }
                }
                return new _Parameter(
                    rawParameter,
                    parameter,
                    deepestRightParen,
                    '',
                    defaultValue,
                    range
                );
            }
        }
    }

    const arrayIndex = maskedParameter.search(/(?<!\.\.\.)\[\s*\](?:\s*\[\s*\])*/);

    return new _Parameter(
        rawParameter,
        parameter,
        arrayIndex !== -1 ? arrayIndex : parameter.length,
        '',
        defaultValue,
        range
    );
}

class _ParameterList extends Array<Parameter> implements ParameterList {
    readonly range: vscode.Range;

    constructor(range: vscode.Range) {
        super();
        this.range = range;
    }

    isEqual(other: ParameterList): boolean {
        return util.arraysAreEqual(this, other, (a, b) => a.isEqual(b));
    }

    isReordered(other: ParameterList): boolean {
        if (this.length !== other.length || this.isEqual(other)) {
            return false;
        }

        const sorted = this.slice().sort(compareParameters);
        const otherSorted = other.slice().sort(compareParameters);

        return util.arraysAreEqual(sorted, otherSorted, (a, b) => a.isEqual(b));
    }

    typesAreEqual(other: ParameterList): boolean {
        return util.arraysAreEqual(this, other, (a, b) => a.normalizedType === b.normalizedType);
    }

    typesAreReordered(other: ParameterList): boolean {
        if (this.length !== other.length || this.typesAreEqual(other)) {
            return false;
        }

        const sortedTypes = this.map(parameter => parameter.normalizedType).sort();
        const otherSortedTypes = other.map(parameter => parameter.normalizedType).sort();

        return util.arraysAreEqual(sortedTypes, otherSortedTypes);
    }
}

function compareParameters(a: Parameter, b: Parameter): number {
    if (a.normalizedType !== b.normalizedType) {
        return a.normalizedType < b.normalizedType ? -1 : 1;
    }
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
}

class _Parameter implements Parameter {
    private _normalizedType?: string;
    readonly isExplicitObjectParameter: boolean;

    get normalizedType(): string {
        return this._normalizedType ?? (this._normalizedType = parse.normalizeSourceText(this.type));
    }

    constructor(
        readonly text: string,
        readonly type: string,
        readonly indexOfName: number,
        readonly name: string,
        readonly defaultValue: string,
        readonly range: vscode.Range
    ) {
        this.isExplicitObjectParameter = /^\s*this\b/.test(this.type);
    }

    isEqual(other: Parameter): boolean {
        return this.normalizedType === other.normalizedType && this.name === other.name;
    }

    withName(name: string = this.name): string {
        const typeSnippet = this.type.slice(0, this.indexOfName);
        return /[\w\d_][^\w\d_\s]*$/.test(typeSnippet) && name.length !== 0
                ? typeSnippet + ' ' + name + this.type.slice(this.indexOfName)
                : typeSnippet + name + this.type.slice(this.indexOfName);
    }
}
