import * as vscode from 'vscode';
import * as cfg from './configuration';
import * as parse from './parsing';
import * as util from './utility';
import SourceFile from './SourceFile';
import SourceDocument from './SourceDocument';
import CSymbol from './CSymbol';
import FunctionSignature from './FunctionSignature';
import {
    failure as addDefinitionFailure,
    title as addDefinitionTitle
} from './commands/addDefinition';
import {
    failure as addDeclarationFailure,
    title as addDeclarationTitle
} from './commands/addDeclaration';
import {
    failure as moveDefinitionFailure,
    title as moveDefinitionTitle
} from './commands/moveDefinition';
import {
    failure as getterSetterFailure,
    title as getterSetterTitle
} from './commands/generateGetterSetter';
import { title as operatorTitle } from './commands/generateOperators';
import { failure as createSourceFileFailure } from './commands/createSourceFile';
import {
    failure as addHeaderGuardFailure,
    headerGuardMatchesConfiguredStyle
} from './commands/addHeaderGuard';
import { getMatchingHeaderSource } from './extension';
import { CmanticCommand, CmanticCommandId } from './commands/commands';

function samePath(a?: string, b?: string): boolean {
    if (!a || !b) {
        return false;
    }
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function endPositionAfterText(start: vscode.Position, text: string): vscode.Position {
    const lines = text.split(/\r?\n/);
    if (lines.length === 1) {
        return new vscode.Position(start.line, start.character + lines[0].length);
    }
    return new vscode.Position(start.line + lines.length - 1, lines[lines.length - 1].length);
}

function shiftRangeForEdit(
    range: vscode.Range,
    change: vscode.TextDocumentContentChangeEvent
): vscode.Range {
    const insertedEnd = endPositionAfterText(change.range.start, change.text);
    const lineDelta = insertedEnd.line - change.range.end.line;

    const shiftPosition = (pos: vscode.Position): vscode.Position => {
        if (pos.line > change.range.end.line) {
            return new vscode.Position(Math.max(0, pos.line + lineDelta), pos.character);
        }
        const charDelta = insertedEnd.character - change.range.end.character;
        return new vscode.Position(
            Math.max(0, pos.line + lineDelta),
            Math.max(0, pos.character + charDelta)
        );
    };

    return new vscode.Range(shiftPosition(range.start), shiftPosition(range.end));
}

export class CodeAction extends vscode.CodeAction {
    command: CmanticCommand;

    constructor(
        title: string,
        command: CmanticCommandId,
        kind?: vscode.CodeActionKind
    ) {
        super(title, kind);
        this.title = title;
        this.command = { title: title, command: command };
        this.kind = kind;
    }

    setTitle(title: string): void {
        this.title = title;
        this.command.title = title;
    }

    setCommand(command: CmanticCommandId): void {
        this.command.command = command;
    }

    setArguments(...args: unknown[]): void {
        this.command.arguments = args;
    }

    disable(reason: string): void {
        this.disabled = { reason: reason };
    }

    get isEnabled(): boolean {
        return this.disabled === undefined;
    }
}

interface CodeActionDocumentation {
    kind: vscode.CodeActionKind;
    command: CmanticCommand;
}

export class RefactorAction extends CodeAction {
    static readonly documentation: CodeActionDocumentation = {
        kind: vscode.CodeActionKind.Refactor,
        command: {
            command: 'cmantic.openDocumentation',
            title: 'Learn more about C-mantic Modern refactorings',
            arguments: [vscode.CodeActionKind.Refactor]
        }
    };

    constructor(title: string, command: CmanticCommandId) {
        super(title, command, vscode.CodeActionKind.Refactor);
    }
}

export class SourceAction extends CodeAction {
    static readonly documentation: CodeActionDocumentation = {
        kind: vscode.CodeActionKind.Source,
        command: {
            command: 'cmantic.openDocumentation',
            title: 'Learn more about C-mantic Modern source actions',
            arguments: [vscode.CodeActionKind.Source]
        }
    };

    constructor(title: string, command: CmanticCommandId) {
        super(title, command, vscode.CodeActionKind.Source);
    }
}

class LinkedLocation extends vscode.Location {
    readonly linkedLocation: vscode.Location;

    constructor(symbol: CSymbol, linkedLocation: vscode.Location) {
        super(symbol.uri, declarationRange(symbol));
        this.linkedLocation = linkedLocation;
    }
}

export class CodeActionProvider
    extends vscode.Disposable
    implements vscode.CodeActionProvider {
    static readonly metadata: vscode.CodeActionProviderMetadata = {
        providedCodeActionKinds: [
            vscode.CodeActionKind.QuickFix,
            vscode.CodeActionKind.Refactor,
            vscode.CodeActionKind.Source
        ],
        documentation: [
            RefactorAction.documentation,
            SourceAction.documentation
        ]
    };

    private addDefinitionEnabled!: boolean;
    private addDeclarationEnabled!: boolean;
    private moveDefinitionEnabled!: boolean;
    private generateGetterSetterEnabled!: boolean;
    private updateSignatureEnabled!: boolean;

    private currentFunction?: LinkedLocation;
    private currentSig?: FunctionSignature;
    private changedFunction?: LinkedLocation;
    private previousSig?: FunctionSignature;

    private readonly disposables: vscode.Disposable[];

    constructor() {
        super(() =>
            this.disposables.forEach((disposable) => disposable.dispose())
        );

        this.updateEnabledCodeActions();

        this.disposables = [
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration(cfg.cmanticKey)) {
                    this.updateEnabledCodeActions();
                }
            }),
            vscode.workspace.onDidChangeTextDocument((event) => {
                if (samePath(event.document.uri.fsPath, this.currentFunction?.uri.fsPath)) {
                    for (const change of event.contentChanges) {
                        this.handleChangesToFunctionSignature(change);
                    }
                }
            })
        ];
    }

    updateEnabledCodeActions(): void {
        this.addDefinitionEnabled = cfg.addDefinitionEnabled();
        this.addDeclarationEnabled = cfg.addDeclarationEnabled();
        this.moveDefinitionEnabled = cfg.moveDefinitionEnabled();
        this.generateGetterSetterEnabled = cfg.generateGetterSetterEnabled();
        this.updateSignatureEnabled = cfg.updateSignatureEnabled();

        if (!this.updateSignatureEnabled) {
            this.currentFunction = undefined;
            this.currentSig = undefined;
            this.changedFunction = undefined;
            this.previousSig = undefined;
        }
    }

    async provideCodeActions(
        document: vscode.TextDocument,
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        token?: vscode.CancellationToken
    ): Promise<CodeAction[]> {
        if (context.only) {
            const providedKinds =
                CodeActionProvider.metadata.providedCodeActionKinds ?? [];
            const matchesAnyProvidedKind = providedKinds.some((kind) =>
                context.only?.contains(kind)
            );
            if (!matchesAnyProvidedKind) {
                return [];
            }
        }

        const sourceDoc = new SourceDocument(document);

        const [matchingUri, symbol] = await Promise.all([
            getMatchingHeaderSource(sourceDoc.uri).catch(() => undefined),
            sourceDoc.getSymbol(rangeOrSelection.start).catch(() => undefined)
        ]);

        if (token?.isCancellationRequested) {
            return [];
        }

        const codeActions = await Promise.all([
            this.getRefactorings(
                rangeOrSelection,
                context,
                symbol,
                sourceDoc,
                matchingUri
            ),
            this.getSourceActions(
                rangeOrSelection,
                context,
                sourceDoc,
                matchingUri
            )
        ]);

        if (token?.isCancellationRequested) {
            return [];
        }

        const wantsSignatureTracking = !context.only
            || context.only.contains(vscode.CodeActionKind.Refactor)
            || context.only.contains(vscode.CodeActionKind.QuickFix);
        if (this.updateSignatureEnabled && wantsSignatureTracking) {
            setImmediate(() => {
                void this.updateTrackedFunction(symbol).catch(() => undefined);
            });
        }

        const allActions = codeActions.flat();
        if (!context.only) {
            return allActions;
        }
        return allActions.filter(
            (action) =>
                action.kind !== undefined &&
                context.only?.contains(action.kind)
        );
    }

    resolveCodeAction(codeAction: CodeAction): CodeAction {
        if (codeAction.command.command === 'cmantic.updateSignature') {
            this.changedFunction = undefined;
            this.previousSig = undefined;
        }
        return codeAction;
    }

    private handleChangesToFunctionSignature(
        change: vscode.TextDocumentContentChangeEvent
    ): void {
        if (!this.currentFunction) {
            return;
        }

        if (change.range.end.isBefore(this.currentFunction.range.start)) {
            this.currentFunction.range = shiftRangeForEdit(this.currentFunction.range, change);
            return;
        }

        if (change.range.contains(this.currentFunction.range)) {
            this.currentFunction = undefined;
            this.currentSig = undefined;
            return;
        }

        if (change.range.intersection(this.currentFunction.range)) {
            const insertedEnd = endPositionAfterText(change.range.start, change.text);
            const postEditRange = new vscode.Range(change.range.start, insertedEnd);
            this.currentFunction.range = this.currentFunction.range
                .union(change.range)
                .union(postEditRange);
            this.changedFunction = this.currentFunction;
            if (
                !this.previousSig?.range.intersection(
                    this.changedFunction.range
                )
            ) {
                this.previousSig = this.currentSig;
            }
        }
    }

    private async updateTrackedFunction(symbol?: CSymbol): Promise<void> {
        if (!symbol) {
            return;
        }

        let linkedLocation: vscode.Location | undefined;
        if (symbol.isFunctionDeclaration()) {
            linkedLocation = await symbol.findDefinition();
        } else if (symbol.isFunctionDefinition()) {
            linkedLocation = await symbol.findDeclaration();
        } else {
            return;
        }

        if (!linkedLocation) {
            return;
        }

        try {
            const sig = new FunctionSignature(symbol);
            this.currentFunction = new LinkedLocation(symbol, linkedLocation);
            this.currentSig = sig;
        } catch {
            return;
        }
    }

    private async getRefactorings(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        symbol: CSymbol | undefined,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<RefactorAction[]> {
        const wantsRefactor =
            !context.only ||
            context.only.contains(vscode.CodeActionKind.Refactor);
        const wantsQuickFix =
            !context.only ||
            context.only.contains(vscode.CodeActionKind.QuickFix);

        if (!wantsRefactor && !wantsQuickFix) {
            return [];
        } else if (!symbol) {
            return wantsRefactor
                ? this.getFileRefactorings(context, sourceDoc, matchingUri)
                : [];
        }

        const tasks: Promise<RefactorAction | RefactorAction[] | undefined>[] =
            [
                this.getUpdateSignatureRefactoring(
                    rangeOrSelection,
                    context,
                    symbol,
                    sourceDoc
                ),
                this.getAddDeclarationRefactoring(
                    rangeOrSelection,
                    context,
                    symbol,
                    sourceDoc,
                    matchingUri
                ),
                this.getMoveDefinitionRefactorings(
                    rangeOrSelection,
                    context,
                    symbol,
                    sourceDoc,
                    matchingUri
                )
            ];

        if (wantsRefactor) {
            tasks.push(
                this.getAddDefinitionRefactorings(
                    context,
                    symbol,
                    sourceDoc,
                    matchingUri
                ),
                this.getGetterSetterRefactorings(
                    rangeOrSelection,
                    context,
                    symbol,
                    sourceDoc,
                    matchingUri
                ),
                this.getClassRefactorings(context, symbol, sourceDoc),
                this.getFileRefactorings(context, sourceDoc, matchingUri)
            );
        }

        const refactorActions = await Promise.all(tasks);

        return refactorActions
            .flat()
            .filter((action): action is RefactorAction => action !== undefined);
    }

    private shouldProvideAddDefinition(
        context: vscode.CodeActionContext,
        symbol: CSymbol
    ): boolean {
        return (
            symbol.isFunctionDeclaration() &&
            (this.addDefinitionEnabled ||
                !!context.only?.contains(vscode.CodeActionKind.Refactor))
        );
    }

    private shouldProvideAddDeclaration(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        symbol: CSymbol
    ): boolean {
        return (
            symbol.isFunctionDefinition() &&
            ((this.addDeclarationEnabled &&
                symbol.selectionRange.contains(rangeOrSelection.start)) ||
                !!context.only?.contains(vscode.CodeActionKind.Refactor))
        );
    }

    private shouldProvideMoveDefinition(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        symbol: CSymbol
    ): boolean {
        return (
            symbol.isFunctionDefinition() &&
            ((this.moveDefinitionEnabled &&
                symbol.selectionRange.contains(rangeOrSelection.start)) ||
                !!context.only?.contains(vscode.CodeActionKind.Refactor))
        );
    }

    private shouldProvideGetterSetter(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        symbol: CSymbol
    ): boolean {
        return (
            symbol.document.languageId === 'cpp' &&
            symbol.isMemberVariable() &&
            ((this.generateGetterSetterEnabled &&
                symbol.selectionRange.contains(rangeOrSelection.start)) ||
                !!context.only?.contains(vscode.CodeActionKind.Refactor))
        );
    }

    private shouldProvideClassRefactorings(
        context: vscode.CodeActionContext,
        symbol: CSymbol
    ): boolean {
        return (
            symbol.document.languageId === 'cpp' &&
            (symbol.isClassType() || !!symbol.parent?.isClassType()) &&
            !!context.only?.contains(vscode.CodeActionKind.Refactor)
        );
    }

    private async getUpdateSignatureRefactoring(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        symbol: CSymbol,
        sourceDoc: SourceDocument
    ): Promise<RefactorAction | undefined> {
        if (
            !this.changedFunction ||
            !this.previousSig ||
            !samePath(symbol.uri.fsPath, this.changedFunction.uri.fsPath)
        ) {
            return;
        }

        const range = declarationRange(symbol);
        if (
            !range.intersection(this.changedFunction.range) ||
            !range.intersection(rangeOrSelection)
        ) {
            return;
        }
        this.changedFunction.range = range;

        let title: string;
        let p_linkedLocation: Promise<vscode.Location | undefined>;
        if (symbol.isFunctionDeclaration()) {
            title = 'Update Function Definition';
            p_linkedLocation = symbol.findDefinition();
        } else if (symbol.isFunctionDefinition()) {
            title = 'Update Function Declaration';
            p_linkedLocation = symbol.findDeclaration();
        } else {
            return;
        }

        try {
            this.currentSig = new FunctionSignature(symbol);
        } catch {
            return;
        }

        if (
            this.currentSig.name !== this.previousSig.name ||
            ((await p_linkedLocation) &&
                this.currentSig.isEqual(this.previousSig))
        ) {
            return;
        }

        const updateSignature = new RefactorAction(
            title,
            'cmantic.updateSignature'
        );
        updateSignature.setArguments(
            symbol,
            this.previousSig,
            sourceDoc,
            this.changedFunction.linkedLocation
        );

        if (!context.only?.contains(vscode.CodeActionKind.Refactor)) {
            updateSignature.kind = vscode.CodeActionKind.QuickFix;
            updateSignature.isPreferred = true;
            updateSignature.diagnostics = [...context.diagnostics];
        }

        return updateSignature;
    }

    private async getAddDefinitionRefactorings(
        context: vscode.CodeActionContext,
        declaration: CSymbol,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<RefactorAction[] | undefined> {
        if (!this.shouldProvideAddDefinition(context, declaration)) {
            return;
        }

        const p_existingDefinition = declaration.findDefinition();

        const addDefinitionInMatchingSourceFile = new RefactorAction(
            addDefinitionTitle.matchingSourceFile,
            'cmantic.addDefinition'
        );
        const addDefinitionInCurrentFile = new RefactorAction(
            addDefinitionTitle.currentFile,
            'cmantic.addDefinition'
        );

        addDefinitionInMatchingSourceFile.setArguments(
            declaration,
            sourceDoc,
            matchingUri,
            true
        );
        addDefinitionInCurrentFile.setArguments(
            declaration,
            sourceDoc,
            sourceDoc.uri,
            true
        );

        if (declaration.isConstructor()) {
            addDefinitionInCurrentFile.setTitle(
                addDefinitionTitle.constructorCurrentFile
            );
            addDefinitionInMatchingSourceFile.setTitle(
                addDefinitionTitle.constructorMatchingSourceFile
            );
        }

        if (declaration.isInline()) {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.isInline
            );
        } else if (declaration.isConstexpr()) {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.isConstexpr
            );
        } else if (declaration.isConsteval()) {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.isConsteval
            );
        } else if (declaration.hasUnspecializedTemplate()) {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.hasUnspecializedTemplate
            );
        }

        if ((await p_existingDefinition) !== undefined) {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.definitionExists
            );
            addDefinitionInCurrentFile.disable(
                addDefinitionFailure.definitionExists
            );
        }

        if (!sourceDoc.isHeader()) {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.notHeaderFile
            );
        } else if (matchingUri) {
            const displayPath = util.formatPathToDisplay(matchingUri);
            if (declaration.isConstructor()) {
                addDefinitionInMatchingSourceFile.setTitle(
                    `Generate Constructor in "${displayPath}"`
                );
            } else {
                addDefinitionInMatchingSourceFile.setTitle(
                    `Add Definition in "${displayPath}"`
                );
            }
        } else {
            addDefinitionInMatchingSourceFile.disable(
                addDefinitionFailure.noMatchingSourceFile
            );
        }

        return [addDefinitionInMatchingSourceFile, addDefinitionInCurrentFile];
    }

    private async getAddDeclarationRefactoring(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        definition: CSymbol,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<RefactorAction | undefined> {
        if (
            !this.shouldProvideAddDeclaration(
                rangeOrSelection,
                context,
                definition
            )
        ) {
            return;
        }

        const p_existingDeclaration = definition.findDeclaration();

        const addDeclaration = new RefactorAction(
            addDeclarationTitle.matchingHeaderFile,
            'cmantic.addDeclaration'
        );

        const declaration = await (async function (): Promise<
            CSymbol | undefined
        > {
            const existingDeclaration = await p_existingDeclaration;
            if (existingDeclaration) {
                const declarationDoc = samePath(
                    existingDeclaration.uri.fsPath,
                    sourceDoc.uri.fsPath
                )
                    ? sourceDoc
                    : await SourceDocument.open(existingDeclaration.uri);
                return declarationDoc.getSymbol(
                    existingDeclaration.range.start
                );
            }
        })();

        if (
            (declaration?.matches(definition) &&
                SourceFile.isHeader(declaration.uri)) ||
            definition.parent?.isClassType()
        ) {
            addDeclaration.disable(addDeclarationFailure.declarationExists);
        } else {
            const parentClass = await definition.getParentClass();
            if (parentClass) {
                const scopeName = parentClass.templatedName(true);
                if (parentClass.isClass()) {
                    addDeclaration.setTitle(
                        `Add Declaration in class "${scopeName}"`
                    );
                } else {
                    addDeclaration.setTitle(
                        `Add Declaration in struct "${scopeName}"`
                    );
                }
                addDeclaration.setArguments(
                    definition,
                    sourceDoc,
                    parentClass.uri
                );
                if (!context.only?.contains(vscode.CodeActionKind.Refactor)) {
                    addDeclaration.kind = vscode.CodeActionKind.QuickFix;
                    addDeclaration.isPreferred = true;
                    addDeclaration.diagnostics = [...context.diagnostics];
                }
            } else if (matchingUri && SourceFile.isHeader(matchingUri)) {
                const displayPath = util.formatPathToDisplay(matchingUri);
                addDeclaration.setTitle(`Add Declaration in "${displayPath}"`);
                addDeclaration.setArguments(definition, sourceDoc, matchingUri);
            } else {
                addDeclaration.setTitle(addDeclarationTitle.currentFile);
                addDeclaration.setArguments(
                    definition,
                    sourceDoc,
                    sourceDoc.uri
                );
            }
        }

        return addDeclaration;
    }

    private async getMoveDefinitionRefactorings(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        definition: CSymbol,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<RefactorAction[] | undefined> {
        if (
            !this.shouldProvideMoveDefinition(
                rangeOrSelection,
                context,
                definition
            )
        ) {
            return;
        }

        const moveDefinitionToMatchingSourceFile = new RefactorAction(
            moveDefinitionTitle.matchingSourceFile,
            'cmantic.moveDefinitionToMatchingSourceFile'
        );
        const moveDefinitionIntoOrOutOfClass = new RefactorAction(
            moveDefinitionTitle.intoOrOutOfClass,
            'cmantic.moveDefinitionIntoOrOutOfClass'
        );

        let declaration: CSymbol | undefined;

        const configureMoveIntoParentClass = async (): Promise<void> => {
            const parentClass = await definition.getParentClass();
            if (parentClass) {
                moveDefinitionIntoOrOutOfClass.setArguments(
                    definition,
                    parentClass.document,
                    undefined
                );
                const scopeName = parentClass.templatedName(true);
                if (parentClass.isClass()) {
                    moveDefinitionIntoOrOutOfClass.setTitle(
                        `${moveDefinitionTitle.intoClass} "${scopeName}"`
                    );
                } else {
                    moveDefinitionIntoOrOutOfClass.setTitle(
                        `${moveDefinitionTitle.intoStruct} "${scopeName}"`
                    );
                }
                if (!context.only?.contains(vscode.CodeActionKind.Refactor)) {
                    moveDefinitionIntoOrOutOfClass.kind =
                        vscode.CodeActionKind.QuickFix;
                    moveDefinitionIntoOrOutOfClass.diagnostics = [
                        ...context.diagnostics
                    ];
                }
            } else {
                moveDefinitionIntoOrOutOfClass.setArguments(
                    definition,
                    undefined,
                    undefined
                );
                moveDefinitionIntoOrOutOfClass.disable(
                    moveDefinitionFailure.notMemberFunction
                );
            }
        };

        if (definition.parent?.isClassType()) {
            if (definition.parent.isClass()) {
                moveDefinitionIntoOrOutOfClass.setTitle(
                    moveDefinitionTitle.outOfClass
                );
            } else {
                moveDefinitionIntoOrOutOfClass.setTitle(
                    moveDefinitionTitle.outOfStruct
                );
            }
            moveDefinitionIntoOrOutOfClass.setArguments(
                definition,
                sourceDoc,
                undefined
            );
        } else {
            const declarationLocation = await definition.findDeclaration();
            if (
                declarationLocation !== undefined &&
                (samePath(declarationLocation.uri.fsPath, definition.uri.fsPath) ||
                    samePath(declarationLocation.uri.fsPath, matchingUri?.fsPath))
            ) {
                const declarationDoc = samePath(
                    declarationLocation.uri.fsPath,
                    sourceDoc.uri.fsPath
                )
                    ? sourceDoc
                    : await SourceDocument.open(declarationLocation.uri);
                declaration = await declarationDoc.getSymbol(
                    declarationLocation.range.start
                );

                if (declaration?.parent?.isClass()) {
                    const scopeName = declaration.parent.templatedName(true);
                    moveDefinitionIntoOrOutOfClass.setTitle(
                        `${moveDefinitionTitle.intoClass} "${scopeName}"`
                    );
                    moveDefinitionIntoOrOutOfClass.setArguments(
                        definition,
                        declarationDoc,
                        declaration
                    );
                } else if (declaration?.parent?.isStruct()) {
                    const scopeName = declaration.parent.templatedName(true);
                    moveDefinitionIntoOrOutOfClass.setTitle(
                        `${moveDefinitionTitle.intoStruct} "${scopeName}"`
                    );
                    moveDefinitionIntoOrOutOfClass.setArguments(
                        definition,
                        declarationDoc,
                        declaration
                    );
                } else {
                    await configureMoveIntoParentClass();
                }
            } else {
                await configureMoveIntoParentClass();
            }
        }

        if (definition.isInline() && (!declaration || declaration.isInline())) {
            moveDefinitionToMatchingSourceFile.disable(
                moveDefinitionFailure.isInline
            );
        } else if (definition.isConstexpr()) {
            moveDefinitionToMatchingSourceFile.disable(
                moveDefinitionFailure.isConstexpr
            );
        } else if (definition.isConsteval()) {
            moveDefinitionToMatchingSourceFile.disable(
                moveDefinitionFailure.isConsteval
            );
        } else if (
            declaration?.isUnspecializedTemplate() ||
            definition.isUnspecializedTemplate()
        ) {
            moveDefinitionToMatchingSourceFile.disable(
                moveDefinitionFailure.isTemplate
            );
        } else if (
            declaration?.parent?.hasUnspecializedTemplate() ||
            definition.parent?.hasUnspecializedTemplate()
        ) {
            moveDefinitionToMatchingSourceFile.disable(
                moveDefinitionFailure.isClassTemplate
            );
        }

        if (matchingUri) {
            const displayPath = util.formatPathToDisplay(matchingUri);
            moveDefinitionToMatchingSourceFile.setTitle(
                `Move Definition to "${displayPath}"`
            );
        } else {
            moveDefinitionToMatchingSourceFile.disable(
                moveDefinitionFailure.noMatchingSourceFile
            );
        }

        moveDefinitionToMatchingSourceFile.setArguments(
            definition,
            matchingUri,
            declaration
        );

        if (sourceDoc.languageId === 'cpp') {
            return [
                moveDefinitionToMatchingSourceFile,
                moveDefinitionIntoOrOutOfClass
            ];
        } else {
            return [moveDefinitionToMatchingSourceFile];
        }
    }

    private async getGetterSetterRefactorings(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        memberVariable: CSymbol,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<RefactorAction[] | undefined> {
        if (
            !this.shouldProvideGetterSetter(
                rangeOrSelection,
                context,
                memberVariable
            )
        ) {
            return;
        }

        const titleSnippet = ` for "${memberVariable.name}"`;
        const generateGetterSetter = new RefactorAction(
            getterSetterTitle.getterSetter + titleSnippet,
            'cmantic.generateGetterSetterFor'
        );
        const generateGetter = new RefactorAction(
            getterSetterTitle.getter + titleSnippet,
            'cmantic.generateGetterFor'
        );
        const generateSetter = new RefactorAction(
            getterSetterTitle.setter + titleSnippet,
            'cmantic.generateSetterFor'
        );

        generateGetterSetter.setArguments(
            memberVariable,
            sourceDoc,
            matchingUri
        );
        generateGetter.setArguments(memberVariable, sourceDoc, matchingUri);
        generateSetter.setArguments(memberVariable, sourceDoc, matchingUri);

        const getter = memberVariable.parent?.findGetterFor(memberVariable);
        const setter = memberVariable.parent?.findSetterFor(memberVariable);

        if (getter) {
            generateGetterSetter.disable(
                getterSetterFailure.getterOrSetterExists
            );
            generateGetter.disable(getterSetterFailure.getterExists);
        }

        if (setter) {
            generateGetterSetter.disable(
                getterSetterFailure.getterOrSetterExists
            );
            generateSetter.disable(getterSetterFailure.setterExists);
        } else if (memberVariable.isConst()) {
            generateGetterSetter.disable(getterSetterFailure.isConst);
            generateSetter.disable(getterSetterFailure.isConst);
        }

        return [generateGetterSetter, generateGetter, generateSetter];
    }

    private async getClassRefactorings(
        context: vscode.CodeActionContext,
        symbol: CSymbol,
        sourceDoc: SourceDocument
    ): Promise<RefactorAction[] | undefined> {
        if (!this.shouldProvideClassRefactorings(context, symbol)) {
            return;
        }

        const classSymbol =
            symbol.isClassType() && !symbol.isAnonymous()
                ? symbol
                : symbol.firstNamedParent();
        if (!classSymbol || !classSymbol.isClassType()) {
            return;
        }
        const titleSnippet = ` for "${classSymbol.name}"`;

        const generateEqualityOperators = new RefactorAction(
            operatorTitle.equality + titleSnippet,
            'cmantic.generateEqualityOperators'
        );
        const generateRelationalOperators = new RefactorAction(
            operatorTitle.relational + titleSnippet,
            'cmantic.generateRelationalOperators'
        );
        const generateSpaceshipOperator = new RefactorAction(
            operatorTitle.spaceship + titleSnippet,
            'cmantic.generateSpaceshipOperator'
        );
        const generateStreamOutputOperator = new RefactorAction(
            operatorTitle.streamOutput + titleSnippet,
            'cmantic.generateStreamOutputOperator'
        );
        const generateFormatter = new RefactorAction(
            operatorTitle.formatter + titleSnippet,
            'cmantic.generateFormatter'
        );

        generateEqualityOperators.setArguments(classSymbol, sourceDoc);
        generateRelationalOperators.setArguments(classSymbol, sourceDoc);
        generateSpaceshipOperator.setArguments(classSymbol, sourceDoc);
        generateStreamOutputOperator.setArguments(classSymbol, sourceDoc);
        generateFormatter.setArguments(classSymbol, sourceDoc);

        return [
            generateEqualityOperators,
            generateRelationalOperators,
            generateSpaceshipOperator,
            generateStreamOutputOperator,
            generateFormatter
        ];
    }

    private async getFileRefactorings(
        context: vscode.CodeActionContext,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<RefactorAction[]> {
        if (!context.only?.contains(vscode.CodeActionKind.Refactor)) {
            return [];
        }

        const addDefinitions = new RefactorAction(
            addDefinitionTitle.multiple,
            'cmantic.addDefinitions'
        );
        addDefinitions.setArguments(sourceDoc, matchingUri);

        return [addDefinitions];
    }

    private async getSourceActions(
        rangeOrSelection: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        sourceDoc: SourceDocument,
        matchingUri?: vscode.Uri
    ): Promise<SourceAction[]> {
        const wantsSource =
            !context.only ||
            context.only.contains(vscode.CodeActionKind.Source);
        const wantsQuickFix =
            !context.only ||
            context.only.contains(vscode.CodeActionKind.QuickFix);

        if (!wantsSource && !wantsQuickFix) {
            return [];
        }

        const addHeaderGuard = new SourceAction(
            'Add Header Guard',
            'cmantic.addHeaderGuard'
        );
        addHeaderGuard.setArguments(sourceDoc);

        if (sourceDoc.hasHeaderGuard) {
            addHeaderGuard.setTitle('Amend Header Guard');
            if (headerGuardMatchesConfiguredStyle(sourceDoc)) {
                addHeaderGuard.disable(
                    addHeaderGuardFailure.headerGuardMatches
                );
            } else if (!context.only?.contains(vscode.CodeActionKind.Source)) {
                for (const directive of sourceDoc.headerGuardDirectives) {
                    if (directive.range.contains(rangeOrSelection)) {
                        addHeaderGuard.kind = vscode.CodeActionKind.QuickFix;
                        addHeaderGuard.isPreferred = true;
                        break;
                    }
                }
            }
        }

        if (!context.only?.contains(vscode.CodeActionKind.Source)) {
            return addHeaderGuard.kind === vscode.CodeActionKind.QuickFix
                ? [addHeaderGuard]
                : [];
        }

        const addInclude = new SourceAction(
            'Add Include',
            'cmantic.addInclude'
        );
        const addImport = new SourceAction(
            'Add Import',
            'cmantic.addImport'
        );
        const createMatchingSourceFile = new SourceAction(
            'Create Matching Source File',
            'cmantic.createMatchingSourceFile'
        );

        addInclude.setArguments(sourceDoc);
        addImport.setArguments(sourceDoc);
        createMatchingSourceFile.setArguments(sourceDoc);

        if (!sourceDoc.isHeader()) {
            addHeaderGuard.disable(addHeaderGuardFailure.notHeaderFile);
            createMatchingSourceFile.disable(
                createSourceFileFailure.notHeaderFile
            );
        } else if (matchingUri) {
            createMatchingSourceFile.disable(
                createSourceFileFailure.sourceFileExists
            );
        }

        const actions = [addHeaderGuard, addInclude];
        if (sourceDoc.isModuleUnit()) {
            actions.push(addImport);
        }
        actions.push(createMatchingSourceFile);
        return actions;
    }
}

function declarationRange(symbol: CSymbol): vscode.Range {
    const maskedText = parse.maskParentheses(symbol.parsableText);
    const startOffset = symbol.startOffset();
    const nameStartIndex = Math.max(
        0,
        symbol.document.offsetAt(symbol.selectionRange.start) - startOffset
    );
    let searchStart = nameStartIndex;
    if (symbol.isFunction()) {
        const operatorSpecialMatch = /^operator\s*(?:\(\s*\)|\[\s*\])/.exec(symbol.parsableText.slice(nameStartIndex));
        const paramSearchStart = operatorSpecialMatch
            ? nameStartIndex + operatorSpecialMatch[0].length
            : nameStartIndex;
        const paramStartIndex = maskedText.indexOf('(', paramSearchStart);
        const paramEndIndex = paramStartIndex !== -1 ? maskedText.indexOf(')', paramStartIndex) : -1;
        searchStart = paramEndIndex !== -1
            ? paramEndIndex + 1
            : Math.max(nameStartIndex, symbol.document.offsetAt(symbol.selectionRange.end) - startOffset);
    } else {
        searchStart = Math.max(
            nameStartIndex,
            symbol.document.offsetAt(symbol.selectionRange.end) - startOffset
        );
    }

    const bodyStartIndex = maskedText.substring(searchStart).search(/{|;$/);
    if (bodyStartIndex === -1) {
        return new vscode.Range(symbol.declarationStart(), symbol.range.end);
    }

    if (!symbol.isConstructor()) {
        return new vscode.Range(
            symbol.declarationStart(),
            symbol.document.positionAt(
                startOffset + searchStart + bodyStartIndex
            )
        );
    }

    // Get the start of the constructor's member initializer list, if one is present.
    const initializerIndex = maskedText
        .substring(searchStart, bodyStartIndex + searchStart)
        .search(/:(?!:)/);
    if (initializerIndex === -1) {
        return new vscode.Range(
            symbol.declarationStart(),
            symbol.document.positionAt(
                startOffset + searchStart + bodyStartIndex
            )
        );
    }
    return new vscode.Range(
        symbol.declarationStart(),
        symbol.document.positionAt(
            startOffset + searchStart + initializerIndex
        )
    );
}
