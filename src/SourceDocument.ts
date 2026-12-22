import * as vscode from 'vscode';
import * as util from './utility';
import * as parse from './parsing';
import SourceFile from './SourceFile';
import SourceSymbol from './SourceSymbol';
import CSymbol from './CSymbol';
import SubSymbol from './SubSymbol';
import { ProposedPosition } from './ProposedPosition';


const re_preprocessorDirective = /(?<=^[ \t]*)#[^\r\n]*\S(?=[ \t]*\r?$)/gm;

interface PreprocessorConditional {
    start: SubSymbol;
    end: SubSymbol;
}

function samePath(a: string, b: string): boolean {
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function positionKey(position: vscode.Position): string {
    return `${position.line}:${position.character}`;
}

/**
 * Represents a C/C++ source file that has access to the contents of the file.
 */
export default class SourceDocument extends SourceFile implements vscode.TextDocument {
    private readonly doc: vscode.TextDocument;
    private readonly proposedDefinitions = new Map<string, vscode.Location>();

    // Don't use these directly; use their getters instead.
    private _cachedVersion: number;
    private _preprocessorDirectives?: SubSymbol[];
    private _conditionals?: PreprocessorConditional[];
    private _includedFiles?: string[];
    private _headerGuardDirectives?: SubSymbol[];
    private _maskedNonSourceText?: string;
    private _maskedCommentsText?: string;
    private _maskedCommentsTextWithEnclosing?: string;

    constructor(document: vscode.TextDocument, sourceFile?: SourceFile) {
        super(document.uri);
        this.doc = document;
        this._cachedVersion = document.version;
        this.symbols = sourceFile?.symbols;
    }

    static async open(uri: vscode.Uri): Promise<SourceDocument> {
        const document = await vscode.workspace.openTextDocument(uri);
        return new SourceDocument(document);
    }

    // Pass through to the provided TextDocument in order to implement vscode.TextDocument.
    get isUntitled(): boolean { return this.doc.isUntitled; }
    get languageId(): string { return this.doc.languageId; }
    get version(): number { return this.doc.version; }
    get isDirty(): boolean { return this.doc.isDirty; }
    get isClosed(): boolean { return this.doc.isClosed; }
    save(): Thenable<boolean> { return this.doc.save(); }
    get eol(): vscode.EndOfLine { return this.doc.eol; }
    get lineCount(): number { return this.doc.lineCount; }

    lineAt(line: number): vscode.TextLine;
    lineAt(position: vscode.Position): vscode.TextLine;
    lineAt(lineOrPos: number | vscode.Position): vscode.TextLine {
        return typeof lineOrPos === 'number' ? this.doc.lineAt(lineOrPos) : this.doc.lineAt(lineOrPos);
    }

    offsetAt(position: vscode.Position): number { return this.doc.offsetAt(position); }
    positionAt(offset: number): vscode.Position { return this.doc.positionAt(offset); }
    getText(range?: vscode.Range): string { return this.doc.getText(range); }
    validateRange(range: vscode.Range): vscode.Range { return this.doc.validateRange(range); }
    validatePosition(position: vscode.Position): vscode.Position { return this.doc.validatePosition(position); }

    getWordRangeAtPosition(position: vscode.Position, regex?: RegExp): vscode.Range | undefined {
        return this.doc.getWordRangeAtPosition(position, regex);
    }

    get endOfLine(): string { return util.endOfLine(this); }

    private invalidateCacheIfStale(): void {
        if (this._cachedVersion !== this.doc.version) {
            this._cachedVersion = this.doc.version;
            this._preprocessorDirectives = undefined;
            this._conditionals = undefined;
            this._includedFiles = undefined;
            this._headerGuardDirectives = undefined;
            this._maskedNonSourceText = undefined;
            this._maskedCommentsText = undefined;
            this._maskedCommentsTextWithEnclosing = undefined;
            this.symbols = undefined;
            this.proposedDefinitions.clear();
        }
    }

    get maskedNonSourceText(): string {
        this.invalidateCacheIfStale();
        if (this._maskedNonSourceText !== undefined) {
            return this._maskedNonSourceText;
        }
        return this._maskedNonSourceText = parse.maskNonSourceText(this.getText());
    }

    get maskedCommentsText(): string {
        this.invalidateCacheIfStale();
        if (this._maskedCommentsText !== undefined) {
            return this._maskedCommentsText;
        }
        return this._maskedCommentsText = parse.maskComments(this.getText(), false);
    }

    get maskedCommentsTextWithEnclosing(): string {
        this.invalidateCacheIfStale();
        if (this._maskedCommentsTextWithEnclosing !== undefined) {
            return this._maskedCommentsTextWithEnclosing;
        }
        return this._maskedCommentsTextWithEnclosing = parse.maskComments(this.getText(), true);
    }

    private async ensureSymbols(): Promise<SourceSymbol[]> {
        this.invalidateCacheIfStale();
        if (!this.symbols) {
            this.symbols = await this.executeSourceSymbolProvider();
        }
        return this.symbols;
    }

    rangeAt(startOffset: number, endOffset: number): vscode.Range {
        const start = this.positionAt(startOffset);
        const end = this.positionAt(endOffset);
        return new vscode.Range(start, end);
    }

    async getSymbol(position: vscode.Position): Promise<CSymbol | undefined> {
        this.invalidateCacheIfStale();
        const symbol = await super.getSymbol(position);
        return symbol ? new CSymbol(symbol, this) : undefined;
    }

    static async getSymbol(location: vscode.Location): Promise<CSymbol | undefined> {
        const sourceDoc = await SourceDocument.open(location.uri);
        return sourceDoc.getSymbol(location.range.start);
    }

    async findMatchingSymbol(target: CSymbol): Promise<CSymbol | undefined> {
        const symbols = await this.ensureSymbols();
        return SourceFile.findMatchingSymbol(target, symbols, this) as CSymbol | undefined;
    }

    async allFunctions(): Promise<CSymbol[]> {
        const symbols = await this.ensureSymbols();
        const sourceDoc = this;

        return function findFunctions(sourceSymbols: SourceSymbol[]): CSymbol[] {
            const functions: CSymbol[] = [];

            sourceSymbols.forEach(symbol => {
                if (symbol.isFunction()) {
                    functions.push(new CSymbol(symbol, sourceDoc));
                } else if (symbol.children.length > 0) {
                    functions.push(...findFunctions(symbol.children));
                }
            });

            return functions;
        } (symbols);
    }

    async namespaces(): Promise<CSymbol[]> {
        const symbols = await this.ensureSymbols();
        const namespaces: CSymbol[] = [];

        symbols.forEach(symbol => {
            if (symbol.isNamespace()) {
                namespaces.push(new CSymbol(symbol, this));
            }
        });

        return namespaces;
    }

    get preprocessorDirectives(): SubSymbol[] {
        this.invalidateCacheIfStale();
        if (this._preprocessorDirectives) {
            return this._preprocessorDirectives;
        }

        this._preprocessorDirectives = [];
        const maskedText = parse.maskNonSourceText(this.getText());

        for (const match of maskedText.matchAll(re_preprocessorDirective)) {
            if (match.index !== undefined) {
                const range = this.rangeAt(match.index, match.index + match[0].length);
                this._preprocessorDirectives.push(new SubSymbol(this, range));
            }
        }

        return this._preprocessorDirectives;
    }

    private get conditionals(): PreprocessorConditional[] {
        this.invalidateCacheIfStale();
        if (this._conditionals) {
            return this._conditionals;
        }

        this._conditionals = [];
        const openConditionals: SubSymbol[] = [];

        for (const directive of this.preprocessorDirectives) {
            const keywordMatch = directive.text().match(/(?<=^#\s*)[\w_][\w\d_]*\b/);
            if (keywordMatch) {
                switch (keywordMatch[0]) {
                case 'if':
                case 'ifdef':
                case 'ifndef':
                    openConditionals.push(directive);
                    break;
                case 'elif':
                case 'elifdef':
                case 'elifndef':
                case 'else': {
                    const start = openConditionals.pop();
                    if (start) {
                        this._conditionals.push({ start, end: directive });
                    }
                    openConditionals.push(directive);
                    break;
                }
                case 'endif': {
                    const start = openConditionals.pop();
                    if (start) {
                        this._conditionals.push({ start, end: directive });
                    }
                    break;
                }
                }
            }
        }

        return this._conditionals;
    }

    get includedFiles(): string[] {
        this.invalidateCacheIfStale();
        if (this._includedFiles) {
            return this._includedFiles;
        }

        this._includedFiles = [];

        for (const directive of this.preprocessorDirectives) {
            const fileMatch = directive.text().match(/(?<=^#\s*include\s*[<"])[^>"]+(?=[>"])/);
            if (fileMatch) {
                this._includedFiles.push(fileMatch[0]);
            }
        }

        return this._includedFiles;
    }

    get headerGuardDirectives(): SubSymbol[] {
        this.invalidateCacheIfStale();
        if (this._headerGuardDirectives) {
            return this._headerGuardDirectives;
        }

        this._headerGuardDirectives = [];
        if (!this.isHeader()) {
            return this._headerGuardDirectives;
        }

        for (let i = 0; i < this.preprocessorDirectives.length; ++i) {
            const directiveText = this.preprocessorDirectives[i].text();
            if (/^#\s*pragma\s+once\b/.test(directiveText)) {
                this._headerGuardDirectives.push(this.preprocessorDirectives[i]);
            }

            const guardMatch = directiveText.match(
                /^#\s*(?:ifndef\s+([\w_][\w\d_]*)|if\s+!\s*defined\s*(?:\(\s*([\w_][\w\d_]*)\s*\)|([\w_][\w\d_]*)))\b/
            );
            const guardMacro = guardMatch?.[1] ?? guardMatch?.[2] ?? guardMatch?.[3];
            if (guardMacro && i + 1 < this.preprocessorDirectives.length) {
                const re_headerGuardDefine = new RegExp(`^#\\s*define\\s+${guardMacro}\\b`);
                if (re_headerGuardDefine.test(this.preprocessorDirectives[i + 1].text())) {
                    this._headerGuardDirectives.push(this.preprocessorDirectives[i]);
                    this._headerGuardDirectives.push(this.preprocessorDirectives[i + 1]);
                    // Follow the conditional chain to its matching #endif.
                    let currentStart = this.preprocessorDirectives[i];
                    let matchingEnd: SubSymbol | undefined;
                    for (let j = this.conditionals.length - 1; j >= 0; --j) {
                        if (this.conditionals[j].start === currentStart) {
                            matchingEnd = this.conditionals[j].end;
                            if (/^#\s*endif\b/.test(matchingEnd.text())) {
                                break;
                            }
                            currentStart = matchingEnd;
                        }
                    }
                    if (matchingEnd) {
                        this._headerGuardDirectives.push(matchingEnd);
                    }
                    break;
                }
            }
        }

        return this._headerGuardDirectives;
    }

    get hasHeaderGuard(): boolean {
        return this.headerGuardDirectives.length > 0;
    }

    get hasPragmaOnce(): boolean {
        for (const directive of this.headerGuardDirectives) {
            if (/^#\s*pragma\s+once\b/.test(directive.text())) {
                return true;
            }
        }
        return false;
    }

    get headerGuardDefine(): string {
        for (const directive of this.headerGuardDirectives) {
            const match = directive.text().match(/(?<=^#\s*define\s+)[\w_][\w\d_]*\b/);
            if (match) {
                return match[0];
            }
        }
        return '';
    }

    positionAfterHeaderGuard(): vscode.Position | undefined {
        for (let i = this.headerGuardDirectives.length - 1; i >= 0; --i) {
            if (!/^#\s*endif\b/.test(this.headerGuardDirectives[i].text())) {
                return new vscode.Position(this.headerGuardDirectives[i].range.start.line + 1, 0);
            }
        }
    }

    positionAfterHeaderComment(): ProposedPosition {
        const text = this.getText();
        const maskedText = parse.maskComments(text, false);
        const offset = maskedText.search(/\S/);
        if (offset !== -1) {
            // Return position before first non-comment text.
            return new ProposedPosition(this.positionAt(offset), { before: true });
        }

        // Return position after header comment when there is no non-comment text in the file.
        const endTrimmedTextLength = text.trimEnd().length;
        return new ProposedPosition(this.positionAt(endTrimmedTextLength), {
            after: endTrimmedTextLength !== 0
        });
    }

    /**
     * Returns the best positions to place new includes (system and project includes).
     * Optionally provide a beforePos to enforce that the positions returned are before it.
     */
    findPositionForNewInclude(beforePos?: vscode.Position): { system: vscode.Position; project: vscode.Position } {
        let systemIncludeLine: number | undefined;
        let projectIncludeLine: number | undefined;

        for (const directive of this.preprocessorDirectives) {
            if (beforePos?.isBefore(directive.range.end)) {
                break;
            }

            const directiveText = directive.text();
            if (/^#\s*include\s*<[^>]+>/.test(directiveText)) {
                systemIncludeLine = directive.range.start.line;
            } else if (/^#\s*include\s*"[^"]+"/.test(directiveText)) {
                projectIncludeLine = directive.range.start.line;
            }
        }

        if (systemIncludeLine === undefined) {
            systemIncludeLine = projectIncludeLine;
        }

        if (projectIncludeLine === undefined) {
            projectIncludeLine = systemIncludeLine;
        }

        if (systemIncludeLine === undefined || projectIncludeLine === undefined) {
            let position = this.positionAfterHeaderGuard();
            if (!position) {
                position = this.positionAfterHeaderComment();
            }
            return { system: position, project: position };
        }

        return {
            system: new vscode.Position(systemIncludeLine + 1, 0),
            project: new vscode.Position(projectIncludeLine + 1, 0)
        };
    }

    isModuleUnit(): boolean {
        return /^\s*(?:export\s+)?module\s+[a-zA-Z_][\w.:]*\s*;/m.test(this.maskedNonSourceText);
    }

    isModuleInterface(): boolean {
        return /^\s*export\s+module\s+[a-zA-Z_][\w.:]*\s*;/m.test(this.maskedNonSourceText);
    }

    isModuleImplementation(): boolean {
        return /^\s*module\s+[a-zA-Z_][\w.:]*\s*;/m.test(this.maskedNonSourceText);
    }

    findPrivateModuleFragment(): vscode.Position | undefined {
        const match = /^\s*module\s*:\s*private\s*;/m.exec(this.maskedNonSourceText);
        if (!match) {
            return undefined;
        }
        return this.positionAt(match.index);
    }

    findPositionForNewImport(): vscode.Position {
        let lastImportLine: number | undefined;
        let moduleDeclLine: number | undefined;

        const lines = this.maskedNonSourceText.split(/\r?\n/);
        for (let i = 0; i < lines.length; ++i) {
            const line = lines[i];
            if (/^\s*(?:export\s+)?import\s+(?:<[^<>\r\n]+>|"[^"\r\n]+"|[:a-zA-Z_][\w.:]*)\s*;/.test(line)) {
                lastImportLine = i;
            } else if (/^\s*(?:export\s+)?module\s+[a-zA-Z_][\w.:]*\s*;/.test(line)) {
                moduleDeclLine = i;
            } else if (/^\s*module\s*:\s*private\s*;/.test(line)) {
                break;
            }
        }

        if (lastImportLine !== undefined) {
            return new vscode.Position(lastImportLine + 1, 0);
        }
        if (moduleDeclLine !== undefined) {
            return new vscode.Position(moduleDeclLine + 1, 0);
        }
        return this.positionAfterHeaderComment();
    }

    async findSmartPositionForFunctionDeclaration(
        definition: CSymbol, targetDoc?: SourceDocument, parentClass?: CSymbol, access?: util.AccessLevel
    ): Promise<ProposedPosition> {
        const symbols = await this.ensureSymbols();
        if (!targetDoc) {
            targetDoc = this;
        }

        const targetSymbols = await targetDoc.ensureSymbols();

        if (targetSymbols.length === 0) {
            return util.positionAfterLastNonEmptyLine(targetDoc);
        } else if (!samePath(definition.uri.fsPath, this.uri.fsPath) || (!definition.parent && symbols.length === 0)) {
            return targetDoc.positionAfterLastSymbol(targetSymbols);
        }

        if (access !== undefined) {
            const memberPos = await targetDoc.findPositionForMemberFunction(definition, parentClass, access);
            if (memberPos) {
                return memberPos;
            }
        }

        const siblingFunctions = SourceDocument.siblingFunctions(definition, symbols);
        const definitionIndex = SourceDocument.indexOfSymbol(definition, siblingFunctions);
        if (definitionIndex !== -1) {
            const before = siblingFunctions.slice(0, definitionIndex).reverse();
            const after = siblingFunctions.slice(definitionIndex + 1);

            const siblingPos = await this.findPositionRelativeToSiblings(
                    definition, before, after, targetDoc, false, parentClass);
            if (siblingPos) {
                return siblingPos;
            }
        }

        if (access === undefined) {
            const memberPos = await targetDoc.findPositionForMemberFunction(definition, parentClass, access);
            if (memberPos) {
                return memberPos;
            }
        }

        // If a sibling declaration couldn't be found in targetDoc, look for a position in a parent namespace.
        const namespacePos = await targetDoc.findPositionInParentNamespace(definition);
        if (namespacePos) {
            return namespacePos;
        }

        // If all else fails then return a position after the last symbol in the document.
        return targetDoc.positionAfterLastSymbol(targetSymbols);
    }

    /**
     * Returns the best position to place the definition for a function declaration.
     * If targetDoc is undefined then this SourceDocument will be used.
     */
    async findSmartPositionForFunctionDefinition(
        declarationOrPosition: SourceSymbol | CSymbol | ProposedPosition, targetDoc?: SourceDocument
    ): Promise<ProposedPosition> {
        const symbols = await this.ensureSymbols();

        const declaration = await async function (sourceDoc: SourceDocument): Promise<CSymbol | undefined> {
            if (declarationOrPosition instanceof ProposedPosition) {
                return declarationOrPosition.options.relativeTo !== undefined
                        ? sourceDoc.getSymbol(declarationOrPosition.options.relativeTo.start)
                        : sourceDoc.getSymbol(declarationOrPosition);
            } else if (declarationOrPosition instanceof CSymbol) {
                return declarationOrPosition;
            } else {
                return new CSymbol(declarationOrPosition, sourceDoc);
            }
        } (this);

        if (!targetDoc) {
            targetDoc = this;
        }

        const targetSymbols = await targetDoc.ensureSymbols();

        if (targetSymbols.length === 0) {
            return util.positionAfterLastNonEmptyLine(targetDoc);
        } else if (!declaration || !samePath(declaration.uri.fsPath, this.uri.fsPath)
                || (!declaration.parent && symbols.length === 0)) {
            return targetDoc.positionAfterLastSymbol(targetSymbols);
        }

        const siblingFunctions = SourceDocument.siblingFunctions(declaration, symbols);
        const declarationIndex = SourceDocument.indexOfSymbol(declaration, siblingFunctions);
        if (declarationIndex !== -1) {
            const before = siblingFunctions.slice(0, declarationIndex).reverse();
            const after = siblingFunctions.slice(declarationIndex + 1);
            if (declarationOrPosition instanceof ProposedPosition) {
                if (declarationOrPosition.options.after) {
                    before.unshift(declaration);
                } else if (declarationOrPosition.options.before) {
                    after.unshift(declaration);
                }
            }

            const position = await this.findPositionRelativeToSiblings(declaration, before, after, targetDoc, true);
            if (position) {
                return position;
            }
        }

        // If a sibling definition couldn't be found in targetDoc, look for a position in a parent namespace.
        const namespacePos = await targetDoc.findPositionInParentNamespace(declaration);
        if (namespacePos) {
            return namespacePos;
        }

        // If target is a module interface unit with a private module fragment, place definitions below it.
        const privateFragmentPos = targetDoc.findPrivateModuleFragment();
        if (privateFragmentPos) {
            const afterPrivate = targetDoc.positionAfterLastSymbol(targetSymbols);
            if (afterPrivate.isAfter(privateFragmentPos)) {
                return afterPrivate;
            }
            return new ProposedPosition(
                targetDoc.lineAt(privateFragmentPos.line).range.end,
                { after: true }
            );
        }

        // If all else fails then return a position after the last symbol in the document.
        return targetDoc.positionAfterLastSymbol(targetSymbols);
    }

    async findPositionForFunctionDefinition(
        declaration: CSymbol, targetDoc?: SourceDocument
    ): Promise<ProposedPosition> {
        const symbols = await this.ensureSymbols();
        if (!targetDoc) {
            targetDoc = this;
        }

        const targetSymbols = await targetDoc.ensureSymbols();

        if (targetSymbols.length === 0) {
            return util.positionAfterLastNonEmptyLine(targetDoc);
        } else if (!samePath(declaration.uri.fsPath, this.uri.fsPath) || (!declaration.parent && symbols.length === 0)) {
            return targetDoc.positionAfterLastSymbol(targetSymbols);
        }

        // Look for a position in a parent namespace.
        const namespacePos = await targetDoc.findPositionInParentNamespace(declaration);
        if (namespacePos) {
            return namespacePos;
        }

        // If target is a module interface unit with a private module fragment, place definitions below it.
        const privateFragmentPos = targetDoc.findPrivateModuleFragment();
        if (privateFragmentPos) {
            const afterPrivate = targetDoc.positionAfterLastSymbol(targetSymbols);
            if (afterPrivate.isAfter(privateFragmentPos)) {
                return afterPrivate;
            }
            return new ProposedPosition(
                targetDoc.lineAt(privateFragmentPos.line).range.end,
                { after: true }
            );
        }

        // If all else fails then return a position after the last symbol in the document.
        return targetDoc.positionAfterLastSymbol(targetSymbols);
    }

    /**
     * Returns a position after the last symbol in this SourceDocument, or after the last non-empty line.
     */
    async findPositionForNewSymbol(): Promise<ProposedPosition> {
        const symbols = await this.ensureSymbols();
        return this.positionAfterLastSymbol(symbols);
    }

    private async findPositionRelativeToSiblings(
        anchorSymbol: CSymbol,
        before: SourceSymbol[],
        after: SourceSymbol[],
        targetDoc: SourceDocument,
        findDefinition: boolean,
        parentClass?: CSymbol
    ): Promise<ProposedPosition | undefined> {
        const anchorSymbolAllScopes = anchorSymbol.allScopes();

        const searchSiblings = async (
            siblings: SourceSymbol[],
            placeAfter: boolean
        ): Promise<ProposedPosition | undefined> => {
            let checkedFunctionCount = 0;
            for (const symbol of siblings) {
                if (checkedFunctionCount > 5) {
                    break;
                }
                const functionSymbol = new CSymbol(symbol, this);
                const isDeclOrDef = findDefinition
                        ? functionSymbol.isFunctionDeclaration()
                        : functionSymbol.isFunctionDefinition();
                if (!isDeclOrDef) {
                    continue;
                }

                ++checkedFunctionCount;
                const location = findDefinition
                        ? await this.findDefinition(functionSymbol)
                        : await functionSymbol.findDeclaration();
                if (!location || !samePath(location.uri.fsPath, targetDoc.uri.fsPath)) {
                    continue;
                }

                const linkedSymbol = await targetDoc.getSymbol(location.range.start);
                if (!linkedSymbol || linkedSymbol.isClassType()) {
                    /* cpptools can return the class when finding the declaration/definition
                     * of an undeclared member function. */
                    continue;
                }

                if (!util.arraysIntersect(linkedSymbol.allScopes(), anchorSymbolAllScopes)) {
                    continue;
                }

                const insideAnchorParent = samePath(anchorSymbol.uri.fsPath, linkedSymbol.uri.fsPath)
                        && Boolean(anchorSymbol.parent?.range.contains(linkedSymbol.selectionRange));
                const matchesParentClass = !parentClass
                        || (linkedSymbol.parent !== undefined && parentClass.matches(linkedSymbol.parent));

                if (!insideAnchorParent && matchesParentClass) {
                    this.proposedDefinitions.set(
                        positionKey(anchorSymbol.selectionRange.start),
                        new vscode.Location(targetDoc.uri, linkedSymbol.selectionRange)
                    );
                    return placeAfter
                            ? new ProposedPosition(linkedSymbol.trailingCommentEnd(), {
                                relativeTo: linkedSymbol.range,
                                after: true
                            })
                            : new ProposedPosition(linkedSymbol.leadingCommentStart, {
                                relativeTo: linkedSymbol.range,
                                before: true
                            });
                }
            }
            return undefined;
        };

        return (await searchSiblings(before, true)) ?? (await searchSiblings(after, false));
    }

    private async findPositionForMemberFunction(
        symbol: CSymbol,
        parentClass?: CSymbol,
        access?: util.AccessLevel
    ): Promise<ProposedPosition | undefined> {
        if (access === undefined) {
            access = util.AccessLevel.public;
        }

        if (parentClass) {
            return parentClass.findPositionForNewMemberFunction(access);
        }

        const immediateScope = symbol.immediateScope();
        if (immediateScope) {
            const parentClassLocation = await immediateScope.findDefinition();
            if (parentClassLocation && samePath(parentClassLocation.uri.fsPath, this.uri.fsPath)) {
                parentClass = await this.getSymbol(parentClassLocation.range.start);
                if (parentClass?.isClassType()) {
                    return parentClass.findPositionForNewMemberFunction(access);
                }
            }
        }
    }

    private async findPositionInParentNamespace(symbol: CSymbol): Promise<ProposedPosition | undefined> {
        let previousChild = symbol;
        for (const scope of [...symbol.scopes()].reverse()) {
            if (scope.isNamespace()) {
                const targetNamespace = await this.findMatchingSymbol(scope);
                if (targetNamespace) {
                    if (targetNamespace.children.length === 0) {
                        return new ProposedPosition(targetNamespace.bodyStart(), {
                            after: true,
                            indent: previousChild.trueStart.character > scope.trueStart.character
                        });
                    }

                    const lastChild = new CSymbol(targetNamespace.children[targetNamespace.children.length - 1], this);
                    return new ProposedPosition(lastChild.trailingCommentEnd(), {
                        relativeTo: lastChild.range,
                        after: true
                    });
                }
            }

            if (!scope.isQualifiedNamespace()) {
                previousChild = scope;
            }
        }
    }

    private positionAfterLastSymbol(symbols: SourceSymbol[]): ProposedPosition {
        if (symbols.length > 0) {
            const lastSymbol = new CSymbol(symbols[symbols.length - 1], this);
            return new ProposedPosition(lastSymbol.trailingCommentEnd(), {
                relativeTo: lastSymbol.range,
                after: true
            });
        }
        return util.positionAfterLastNonEmptyLine(this);
    }

    private async findDefinition(symbol: SourceSymbol): Promise<vscode.Location | undefined> {
        const definition = this.proposedDefinitions.get(positionKey(symbol.selectionRange.start));
        if (definition) {
            return definition;
        }
        return symbol.findDefinition();
    }

    private static siblingFunctions(symbol: SourceSymbol, topLevelSymbols: SourceSymbol[]): SourceSymbol[] {
        return (symbol.parent ? symbol.parent.children : topLevelSymbols).filter(sibling => {
            return sibling.isFunction();
        });
    }

    private static indexOfSymbol(symbol: SourceSymbol, siblings: SourceSymbol[]): number {
        const declarationSelectionRange = symbol.selectionRange;
        return siblings.findIndex(sibling => {
            return sibling.selectionRange.start.isEqual(declarationSelectionRange.start);
        });
    }
}
