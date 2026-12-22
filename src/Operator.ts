import * as vscode from 'vscode';
import * as cfg from './configuration';
import * as util from './utility';
import SourceDocument from './SourceDocument';
import CSymbol from './CSymbol';
import SubSymbol from './SubSymbol';


export type Operand = CSymbol | SubSymbol;

export abstract class Operator {
    readonly parent: CSymbol;
    abstract isFriend: boolean;
    abstract name: string;
    abstract returnType: string;
    abstract parameters: string;
    isDefaulted: boolean;
    body: string;

    constructor(parent: CSymbol) {
        this.parent = parent;
        this.isDefaulted = false;
        this.body = '';
    }

    get declaration(): string {
        return (this.isFriend ? 'friend ' : '') + this.returnType + this.name
                + '(' + this.parameters + ')' + (this.isFriend ? '' : ' const')
                + (this.isDefaulted ? ' = default' : '');
    }

    async definition(target: SourceDocument, position: vscode.Position, curlySeparator: string): Promise<string> {
        const eol = target.endOfLine;
        const friendSpecifier =
            this.isFriend && (util.containsExclusive(this.parent.range, position)
            && util.pathsEqual(this.parent.document.fileName, target.fileName))
                ? 'friend '
                : '';
        const inlineSpecifier =
            (!util.containsExclusive(this.parent.range, position)
            && util.pathsEqual(this.parent.document.fileName, target.fileName))
                ? 'inline '
                : '';
        const header = this.parent.combinedTemplateStatements(true, eol, !this.isFriend) + friendSpecifier
                + inlineSpecifier + this.returnType + await this.parent.scopeString(target, position, this.isFriend)
                + this.name + '(' + this.parameters + ')' + (this.isFriend ? '' : ' const');

        if (this.isDefaulted) {
            return header + ' = default;';
        }

        const normalizedBody = util.normalizeLineEndings(this.body, eol);
        return header + curlySeparator + '{' + eol + util.indentation() + normalizedBody + eol + '}';
    }
}

export class ComparisonOperator extends Operator {
    isFriend: boolean;
    name: string;
    returnType = 'bool ';
    parameters: string;

    constructor(parent: CSymbol, name: string) {
        super(parent);
        this.isFriend = cfg.friendComparisonOperators(parent.uri);
        this.name = name;
        const type = `const ${parent.templatedName()} &`;
        this.parameters = this.isFriend ? `${type}lhs, ${type}rhs` : `${type}other`;
    }
}

export class EqualOperator extends ComparisonOperator {
    constructor(parent: CSymbol, operands?: Operand[]) {
        super(parent, 'operator==');
        if (operands) {
            this.setOperands(operands);
        }
    }

    setOperands(operands: Operand[]): void {
        this.body = '';
        if (operands.length === 0) {
            return;
        }

        const eol = this.parent.document.endOfLine;
        const indent = util.indentation();
        const alignment = indent.includes(' ') ? '    ' : indent;
        const lhs = cfg.useExplicitThisPointer(this.parent.uri) && !this.isFriend
                ? 'this->' : (this.isFriend ? 'lhs.' : '');
        const lhsCast = this.isFriend ? '(lhs)' : '(*this)';
        const rhs = this.isFriend ? 'rhs.' : 'other.';
        const rhsCast = this.isFriend ? '(rhs)' : '(other)';

        operands.forEach(operand => {
            if (operand instanceof SubSymbol) {
                const cast = `static_cast<const ${operand.name} &>`;
                this.body += `${cast + lhsCast} == ${cast + rhsCast + eol + indent + alignment}&& `;
            } else {
                this.body += `${lhs + operand.name} == ${rhs + operand.name + eol + indent + alignment}&& `;
            }
        });

        this.body = `return ${this.body.slice(0, -3).trimEnd()};`;
    }
}

export class NotEqualOperator extends ComparisonOperator {
    constructor(parent: CSymbol) {
        super(parent, 'operator!=');
        if (this.isFriend) {
            this.body = 'return !(lhs == rhs);';
        } else {
            this.body = 'return !(*this == other);';
        }
    }
}

export class LessThanOperator extends ComparisonOperator {
    constructor(parent: CSymbol, operands?: Operand[]) {
        super(parent, 'operator<');
        if (operands) {
            this.setOperands(operands);
        }
    }

    setOperands(operands: Operand[]): void {
        this.body = '';
        if (operands.length === 0) {
            return;
        }

        const eol = this.parent.document.endOfLine;
        const indent = util.indentation();
        const lhs = cfg.useExplicitThisPointer(this.parent.uri) && !this.isFriend
                ? 'this->' : (this.isFriend ? 'lhs.' : '');
        const lhsCast = this.isFriend ? '(lhs)' : '(*this)';
        const rhs = this.isFriend ? 'rhs.' : 'other.';
        const rhsCast = this.isFriend ? '(rhs)' : '(other)';
        const returnTrue = eol + indent + indent + 'return true;' + eol + indent;
        const returnFalse = eol + indent + indent + 'return false;' + eol + indent;

        const leadingOperands = operands.slice(0, -1);
        const lastOperand = operands[operands.length - 1];
        leadingOperands.forEach(operand => {
            if (operand instanceof SubSymbol) {
                const cast = `static_cast<const ${operand.name} &>`;
                this.body += `if (${cast + lhsCast} < ${cast + rhsCast})${returnTrue}`
                           + `if (${cast + rhsCast} < ${cast + lhsCast})${returnFalse}`;
            } else {
                this.body += `if (${lhs + operand.name} < ${rhs + operand.name})${returnTrue}`
                           + `if (${rhs + operand.name} < ${lhs + operand.name})${returnFalse}`;
            }
        });

        if (lastOperand instanceof SubSymbol) {
            const cast = `static_cast<const ${lastOperand.name} &>`;
            this.body += `return ${cast + lhsCast} < ${cast + rhsCast};`;
        } else {
            this.body += `return ${lhs + lastOperand.name} < ${rhs + lastOperand.name};`;
        }
    }
}

export class GreaterThanOperator extends ComparisonOperator {
    constructor(parent: CSymbol) {
        super(parent, 'operator>');
        if (this.isFriend) {
            this.body = 'return rhs < lhs;';
        } else {
            this.body = 'return other < *this;';
        }
    }
}

export class LessThanOrEqualOperator extends ComparisonOperator {
    constructor(parent: CSymbol) {
        super(parent, 'operator<=');
        if (this.isFriend) {
            this.body = 'return !(rhs < lhs);';
        } else {
            this.body = 'return !(other < *this);';
        }
    }
}

export class GreaterThanOrEqualOperator extends ComparisonOperator {
    constructor(parent: CSymbol) {
        super(parent, 'operator>=');
        if (this.isFriend) {
            this.body = 'return !(lhs < rhs);';
        } else {
            this.body = 'return !(*this < other);';
        }
    }
}

export class SpaceshipOperator extends ComparisonOperator {
    constructor(parent: CSymbol, operands?: Operand[]) {
        super(parent, 'operator<=>');
        this.returnType = 'auto ';
        this.isDefaulted = true;
        if (operands && operands.length > 0) {
            this.setOperands(operands);
        }
    }

    setOperands(operands: Operand[]): void {
        if (operands.length === 0) {
            this.isDefaulted = true;
            this.body = '';
            return;
        }

        this.isDefaulted = false;
        this.body = '';

        const eol = this.parent.document.endOfLine;
        const indent = util.indentation();
        const lhs = cfg.useExplicitThisPointer(this.parent.uri) && !this.isFriend
                ? 'this->' : (this.isFriend ? 'lhs.' : '');
        const lhsCast = this.isFriend ? '(lhs)' : '(*this)';
        const rhs = this.isFriend ? 'rhs.' : 'other.';
        const rhsCast = this.isFriend ? '(rhs)' : '(other)';

        const leadingOperands = operands.slice(0, -1);
        const lastOperand = operands[operands.length - 1];

        leadingOperands.forEach(operand => {
            const cmpExpr = operand instanceof SubSymbol
                    ? `static_cast<const ${operand.name} &>${lhsCast} <=> static_cast<const ${operand.name} &>${rhsCast}`
                    : `${lhs + operand.name} <=> ${rhs + operand.name}`;
            this.body += `if (const auto cmp = ${cmpExpr}; cmp != 0) {${eol}${indent}${indent}return cmp;${eol}${indent}}${eol}${indent}`;
        });

        if (lastOperand instanceof SubSymbol) {
            const cast = `static_cast<const ${lastOperand.name} &>`;
            this.body += `return ${cast + lhsCast} <=> ${cast + rhsCast};`;
        } else {
            this.body += `return ${lhs + lastOperand.name} <=> ${rhs + lastOperand.name};`;
        }
    }
}

export class StreamOutputOperator extends Operator {
    isFriend = true;
    name: string;
    returnType = 'std::ostream &';
    parameters: string;

    constructor(parent: CSymbol, operands?: Operand[]) {
        super(parent);
        this.name = 'operator<<';
        this.parameters = `${this.returnType}os, const ${parent.templatedName()} &rhs`;
        if (operands) {
            this.setOperands(operands);
        }
    }

    setOperands(operands: Operand[]): void {
        this.body = '';
        if (operands.length === 0) {
            this.body += 'return os;';
            return;
        }

        const eol = this.parent.document.endOfLine;
        const indent = util.indentation();
        const alignment = indent.includes(' ') ? '   ' : indent;
        let spacer = '';

        operands.forEach(operand => {
            if (operand instanceof SubSymbol) {
                this.body += `<< static_cast<const ${operand.name} &>(rhs)${eol + indent + alignment}`;
            } else {
                this.body += `<< "${spacer + operand.name}: " << rhs.${operand.name + eol + indent + alignment}`;
            }
            spacer = ' ';
        });

        this.body = `os ${this.body.trimEnd()};${eol + indent}return os;`;
    }
}

export class FormatterSpecialization {
    readonly parent: CSymbol;
    readonly operands: Operand[];

    constructor(parent: CSymbol, operands: Operand[] = []) {
        this.parent = parent;
        this.operands = operands;
    }

    definition(target: SourceDocument): string {
        const eol = target.endOfLine;
        const indent = util.indentation();
        const scopePrefix = this.parent.allScopes()
            .filter(scope => !/anonymous|anon /i.test(scope))
            .map(scope => scope + '::')
            .join('');
        const typeName = scopePrefix + this.parent.templatedName();
        const templateHeader = this.parent.hasUnspecializedTemplate()
                ? this.parent.combinedTemplateStatements(true, eol, true)
                : `template<>` + eol;

        const formatParts: string[] = [];
        const formatArgs: string[] = [];
        this.operands.forEach(operand => {
            if (operand instanceof SubSymbol) {
                formatParts.push('{}');
                formatArgs.push(`static_cast<const ${operand.name} &>(obj)`);
            } else {
                formatParts.push(`${operand.name}: {}`);
                formatArgs.push(`obj.${operand.name}`);
            }
        });

        const formatString = formatParts.length > 0 ? formatParts.join(', ') : '';
        const formatCall = formatArgs.length > 0
                ? `std::format_to(ctx.out(), "${typeName}{{${formatString}}}", ${formatArgs.join(', ')})`
                : `std::format_to(ctx.out(), "${typeName}{{}}")`;

        return templateHeader
                + `struct std::formatter<${typeName}> {` + eol
                + indent + `constexpr auto parse(std::format_parse_context &ctx) {` + eol
                + indent + indent + `return ctx.begin();` + eol
                + indent + `}` + eol
                + eol
                + indent + `auto format(const ${typeName} &obj, std::format_context &ctx) const {` + eol
                + indent + indent + `return ${formatCall};` + eol
                + indent + `}` + eol
                + `};`;
    }
}
