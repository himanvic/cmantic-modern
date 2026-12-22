import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as parse from '../../src/parsing';
import SourceDocument from '../../src/SourceDocument';
import SourceSymbol from '../../src/SourceSymbol';
import CSymbol from '../../src/CSymbol';
import { CodeAction, CodeActionProvider } from '../../src/CodeActionProvider';
import {
    activeLanguageServer,
    getMatchingHeaderSource,
    LanguageServer,
    setActiveLanguageServer
} from '../../src/extension';
import { commandHandlers } from '../../src/commands/commands';
import { expectedLanguageServer, getClass, languageServerExtensionId, re_validSymbolName, wait } from './helpers';


suite('Extension Test Suite', function () {
    this.timeout(process.env.DEBUG_TESTS ? 0 : 90_000);

    const rootPath = path.resolve(__dirname, '..', '..', '..');
    const testWorkspacePath = path.join(rootPath, 'test', 'workspace');

    let sourceDoc: SourceDocument;

    suiteSetup(async function () {
        if (!process.env.DEBUG_TESTS) {
            const languageServerExtension = vscode.extensions.getExtension(languageServerExtensionId());
            assert.ok(languageServerExtension);
            if (!languageServerExtension.isActive) {
                await languageServerExtension.activate();
            }
            assert.ok(languageServerExtension.isActive);
            console.log('Running tests with '
                    + languageServerExtension.id + ' ' + languageServerExtension.packageJSON.version);
        }

        const testFilePath = path.join(testWorkspacePath, 'include', 'derived.h');
        const editor = await vscode.window.showTextDocument(vscode.Uri.file(testFilePath));
        const cppDoc = await vscode.languages.setTextDocumentLanguage(editor.document, 'cpp');
        sourceDoc = new SourceDocument(cppDoc);

        setActiveLanguageServer();

        // Wait until the language server is initialized.
        const waitTime = process.env.CI ? 3_000 : 1_500;
        do {
            await wait(waitTime);
            await sourceDoc.executeSourceSymbolProvider();
        } while (!sourceDoc.symbols);
    });

    test('Test setActiveLanguageServer()', function () {
        setActiveLanguageServer();
        if (process.env.DEBUG_TESTS) {
            assert.notStrictEqual(activeLanguageServer(), LanguageServer.unknown);
        } else {
            assert.strictEqual(activeLanguageServer(), expectedLanguageServer());
        }
    });

    test('Test getMatchingHeaderSource()', async function () {
        this.slow(400);

        const expectedUri = vscode.Uri.file(path.join(testWorkspacePath, 'src', 'derived.cpp'));
        const matchingUri = await getMatchingHeaderSource(sourceDoc.uri);
        assert.ok(matchingUri);
        assert.strictEqual(matchingUri.fsPath, expectedUri.fsPath);

        const originalUri = await getMatchingHeaderSource(matchingUri);
        assert.strictEqual(originalUri?.fsPath, sourceDoc.uri.fsPath);
    });

    test('Test SourceSymbol Hierarchy', function () {
        assert.ok(sourceDoc.symbols);

        function traverseSymbolTree(symbols: SourceSymbol[]): void {
            symbols.forEach(symbol => {
                assert.match(symbol.name, re_validSymbolName);

                symbol.children.forEach(child => {
                    assert.strictEqual(child.parent, symbol);
                });

                traverseSymbolTree(symbol.children);
            });
        }

        traverseSymbolTree(sourceDoc.symbols);
    });

    test('Test CodeActionProvider', async function () {
        this.slow(2_500);

        const codeActionProvider = new CodeActionProvider();
        try {
            const sourceActions: CodeAction[] = await codeActionProvider.provideCodeActions(
                    sourceDoc, sourceDoc.rangeAt(0, 0), { diagnostics: [], only: vscode.CodeActionKind.Source });
            assert.strictEqual(sourceActions.length, 3);
            assert.match(sourceActions[0].title, /^(Add|Amend) Header Guard$/);
            assert.strictEqual(sourceActions[1].title, 'Add Include');
            assert.strictEqual(sourceActions[2].title, 'Create Matching Source File');

            const testClass = getClass(sourceDoc);

            const refactorActions: CodeAction[] = await codeActionProvider.provideCodeActions(
                    sourceDoc, testClass.selectionRange, { diagnostics: [], only: vscode.CodeActionKind.Refactor });
            assert.strictEqual(refactorActions.length, 6);
            assert.strictEqual(refactorActions[0].title, `Generate Equality Operators for "${testClass.name}"`);
            assert.strictEqual(refactorActions[1].title, `Generate Relational Operators for "${testClass.name}"`);
            assert.strictEqual(
                refactorActions[2].title,
                `Generate Three-Way Comparison Operator (<=>) for "${testClass.name}"`
            );
            assert.strictEqual(refactorActions[3].title, `Generate Stream Output Operator for "${testClass.name}"`);
            assert.strictEqual(
                refactorActions[4].title,
                `Generate std::formatter<T> Specialization for "${testClass.name}"`
            );
            assert.strictEqual(refactorActions[5].title, 'Add Definitions...');

            assert.ok(testClass.children.length > 0);

            for (const child of testClass.children) {
                const codeActions: CodeAction[] = await codeActionProvider.provideCodeActions(
                        sourceDoc, child.selectionRange, { diagnostics: [] });

                const member = new CSymbol(child, sourceDoc);
                if (member.isFunctionDeclaration()) {
                    assert.strictEqual(codeActions.length, 2);
                    if (member.isConstructor()) {
                        assert.match(codeActions[0].title, /^Generate Constructor in (".+"|matching source file)$/);
                        assert.strictEqual(codeActions[1].title, 'Generate Constructor in this file');
                    } else {
                        assert.match(codeActions[0].title, /^Add Definition in (".+"|matching source file)$/);
                        assert.strictEqual(codeActions[1].title, 'Add Definition in this file');
                    }
                } else if (member.isFunctionDefinition()) {
                    assert.strictEqual(codeActions.length, 3);
                    assert.match(codeActions[0].title, /^Add Declaration/);
                    assert.match(codeActions[1].title, /^Move Definition to (".+"|matching source file)$/);
                    assert.strictEqual(codeActions[2].title, 'Move Definition below class body');
                } else if (member.isMemberVariable()) {
                    assert.strictEqual(codeActions.length, 3);
                    assert.strictEqual(codeActions[0].title, `Generate Getter and Setter for "${member.name}"`);
                    assert.strictEqual(codeActions[1].title, `Generate Getter for "${member.name}"`);
                    assert.strictEqual(codeActions[2].title, `Generate Setter for "${member.name}"`);
                }
            }
        } finally {
            codeActionProvider.dispose();
        }
    });

    test('Test Parsing Functions', function () {
        /* Since we depend on the specific error message thrown from XRegExp.matchRecursive() in
         * order to mask unbalanced delimiters, we need to test whether the error message has
         * changed in new versions. If the error message has changed then these functions will
         * throw and fail the test. */

        const parentheses = parse.maskParentheses('(foo))');
        assert.strictEqual(parentheses, '(   ) ');

        const braces = parse.maskBraces('{foo}}');
        assert.strictEqual(braces, '{   } ');

        const brackets = parse.maskBrackets('[foo]]');
        assert.strictEqual(brackets, '[   ] ');

        const angleBrackets = parse.maskAngleBrackets('<foo>>');
        assert.strictEqual(angleBrackets, '<   > ');

        const spaceship = parse.maskComparisonOperators('a <=> b');
        assert.strictEqual(spaceship, 'a     b');

        const splice = parse.maskSplices('[:foo:]');
        assert.strictEqual(splice, '       ');

        const nestedSplice = parse.maskSplices('[: a[:b:] :]');
        assert.strictEqual(nestedSplice, '            ');

        const reflection = parse.maskReflectionOperators('^^int');
        assert.strictEqual(reflection, '  int');

        const contract = parse.maskContracts('void f(int x) pre(x > 0) post(r: r > 0)');
        assert.strictEqual(contract, 'void f(int x)                          ');

        const contractWithString = parse.maskContracts('void f(const char *msg) pre(msg != ")")');
        assert.strictEqual(contractWithString, 'void f(const char *msg)                ');

        const trailingWithContract = parse.getTrailingReturnType('int pre(x > 0)');
        assert.strictEqual(trailingWithContract, 'int');

        const trailingWithReflection = parse.getTrailingReturnType('^^int');
        assert.strictEqual(trailingWithReflection.trim(), '^^int');
    });

    test('Test Command Registration', function () {
        const packageJsonPath = path.join(rootPath, 'package.json');
        const packageJson = fs.readFileSync(packageJsonPath, { encoding: 'utf8', flag: 'r' });

        const contributedCommands = JSON.parse(packageJson).contributes.commands;
        assert.ok(contributedCommands instanceof Array);

        contributedCommands.forEach((contributedCommand: { command: string }) => {
            assert.ok(
                Object.keys(commandHandlers).some(command => command === contributedCommand.command),
                `Add '${contributedCommand.command}' to 'src/commands/commands.ts' so that it gets registered.`
            );
        });
    });
});
