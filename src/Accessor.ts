import * as vscode from 'vscode';
import * as cfg from './configuration';
import * as parse from './parsing';
import * as util from './utility';
import SourceDocument from './SourceDocument';
import CSymbol from './CSymbol';


const re_storageSpecifiers = /\b(?:static|mutable|inline|constexpr|constinit|thread_local|extern)\b/g;
const re_cvQualifiers = /\b(?:const|volatile)\b/g;

enum MemberFunctionQualifier {
    None,
    Const,
    Static
}

/**
 * Represents a new accessor member function for a member variable.
 */
export abstract class Accessor {
    readonly memberVariable: CSymbol;
    readonly namedParent?: CSymbol;
    protected qualifier: MemberFunctionQualifier;

    abstract name: string;
    abstract returnType: string;
    abstract parameter: string;
    abstract body: string;

    constructor(memberVariable: CSymbol) {
        this.memberVariable = memberVariable;
        this.namedParent = memberVariable.firstNamedParent();
        this.qualifier = memberVariable.isStatic() ? MemberFunctionQualifier.Static : MemberFunctionQualifier.None;
    }

    get isConst(): boolean { return this.qualifier === MemberFunctionQualifier.Const; }

    get isStatic(): boolean { return this.qualifier === MemberFunctionQualifier.Static; }

    get declaration(): string {
        return (this.isStatic ? 'static ' : '') + this.returnType + this.name
                + '(' + this.parameter + ')' + (this.isConst ? ' const' : '');
    }

    async definition(target: SourceDocument, position: vscode.Position, curlySeparator: string): Promise<string> {
        const eol = target.endOfLine;
        const inlineSpecifier =
            ((!this.namedParent || !util.containsExclusive(this.namedParent.range, position))
            && util.pathsEqual(this.memberVariable.document.fileName, target.fileName))
                ? 'inline '
                : '';
        return this.memberVariable.combinedTemplateStatements(true, eol) + inlineSpecifier
                + this.returnType + await this.memberVariable.scopeString(target, position)
                + this.name + '(' + this.parameter + ')' + (this.isConst ? ' const' : '')
                + curlySeparator + '{' + eol + util.indentation() + this.body + eol + '}';
    }

    protected memberPrefix(): string {
        if (cfg.useExplicitThisPointer(this.memberVariable.uri) && !this.isStatic) {
            return 'this->';
        } else if (this.isStatic && this.namedParent) {
            return this.namedParent.name + '::';
        } else {
            return '';
        }
    }
}

/**
 * Represents a new getter member function for a member variable.
 */
export class Getter extends Accessor {
    name: string;
    returnType: string;
    parameter: string;
    body: string;

    constructor(memberVariable: CSymbol) {
        super(memberVariable);
        this.qualifier = this.isStatic ? this.qualifier : MemberFunctionQualifier.Const;
        this.returnType = cleanMemberType(memberVariable.parsableLeadingText, true);

        const rawGetterName = memberVariable.getterName();
        this.name = isBoolType(this.returnType) ? formatBoolGetterName(rawGetterName) : rawGetterName;

        this.parameter = '';
        this.body = `return ${this.memberPrefix() + memberVariable.name};`;
    }
}

/**
 * Represents a new setter member function for a member variable.
 */
export class Setter extends Accessor {
    name: string;
    returnType: string;
    parameter: string;
    body: string;
    private readonly parameterName: string;

    /**
     * This builder method is necessary since CSymbol.isPrimitive() is asynchronous.
     */
    static async create(memberVariable: CSymbol): Promise<Setter> {
        const setter = new Setter(memberVariable);
        const type = cleanMemberType(memberVariable.parsableLeadingText, false);
        const hasLeadingConst = /^const\b/.test(type);

        if (!memberVariable.isPointer() && !(await memberVariable.isPrimitive(cfg.resolveTypes(memberVariable.uri)))) {
            const constPrefixedType = hasLeadingConst ? type : 'const ' + type;
            setter.parameter = (memberVariable.isReference()
                ? constPrefixedType
                : constPrefixedType + '&'
            ) + setter.parameterName;
        } else {
            const cleanedType = type.replace(/&(?!.*>)/, '');
            const separator = cleanedType.length > 0 && !/[\s*]$/.test(cleanedType) ? ' ' : '';
            setter.parameter = cleanedType + separator + setter.parameterName;
        }

        return setter;
    }

    private constructor(memberVariable: CSymbol) {
        super(memberVariable);
        this.name = memberVariable.setterName();
        this.returnType = 'void ';
        const memberPrefix = this.memberPrefix();
        let baseName = memberVariable.baseName();
        if (baseName !== memberVariable.name) {
            this.parameterName = baseName;
        } else {
            baseName = cfg.formatToCaseStyle(baseName, memberVariable.uri);
            if (baseName !== memberVariable.name || memberPrefix) {
                this.parameterName = baseName;
            } else {
                this.parameterName = baseName + '_';
            }
        }
        this.parameter = '';
        this.body = `${memberPrefix + memberVariable.name} = ${this.parameterName};`;
    }
}

function cleanMemberType(rawLeadingText: string, stripTopLevelCv: boolean): string {
    const withoutNoise = parse.removeAttributes(parse.removeComments(rawLeadingText));
    const masked = parse.maskAngleBrackets(withoutNoise);

    const rangesToRemove: Array<[number, number]> = [];
    for (const match of masked.matchAll(re_storageSpecifiers)) {
        if (match.index !== undefined) {
            rangesToRemove.push([match.index, match.index + match[0].length]);
        }
    }

    if (stripTopLevelCv) {
        const lastRefIndex = masked.lastIndexOf('&');
        const lastPtrIndex = masked.lastIndexOf('*');
        if (lastRefIndex === -1) {
            const cvStartOffset = lastPtrIndex === -1 ? 0 : lastPtrIndex + 1;
            for (const match of masked.slice(cvStartOffset).matchAll(re_cvQualifiers)) {
                if (match.index !== undefined) {
                    const start = cvStartOffset + match.index;
                    rangesToRemove.push([start, start + match[0].length]);
                }
            }
        }
    }

    rangesToRemove.sort((a, b) => b[0] - a[0]);
    let cleaned = withoutNoise;
    for (const [start, end] of rangesToRemove) {
        cleaned = cleaned.slice(0, start) + cleaned.slice(end);
    }

    cleaned = cleaned.replace(/\s+/g, ' ').trimStart();
    if (cleaned.length > 0 && !/[\s*&]$/.test(cleaned)) {
        cleaned += ' ';
    }
    return cleaned;
}

function isBoolType(returnType: string): boolean {
    return /^bool\s*$/.test(returnType.trim());
}

function formatBoolGetterName(getterName: string): string {
    if (getterName.startsWith('get_is_')) {
        return getterName.slice(4);
    }
    if (getterName.startsWith('get_')) {
        return 'is_' + getterName.slice(4);
    }

    if (/^getIs[A-Z]/.test(getterName)) {
        return 'is' + getterName.slice(5);
    }
    if (/^get[A-Z]/.test(getterName)) {
        return 'is' + getterName.slice(3);
    }
    if (/^GetIs[A-Z]/.test(getterName)) {
        return 'Is' + getterName.slice(5);
    }
    if (/^Get[A-Z]/.test(getterName)) {
        return 'Is' + getterName.slice(3);
    }
    return getterName;
}
