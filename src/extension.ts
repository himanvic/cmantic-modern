import * as vscode from 'vscode';
import * as cfg from './configuration';
import * as util from './utility';
import Logger from './Logger';
import HeaderSourceCache from './HeaderSourceCache';
import { commandHandlers } from './commands/commands';
import { CodeActionProvider } from './CodeActionProvider';
import { cclsId, clangdId, cpptoolsId, LanguageServer } from './common';


export const cmanticId = 'himanvic.cmantic-modern';

export const logger = new Logger('C-mantic Modern');

const codeActionProvider = new CodeActionProvider();
const headerSourceCache = new HeaderSourceCache();
let languageServerPollTimer: NodeJS.Timeout | undefined;
const disposables: vscode.Disposable[] = [logger, codeActionProvider];

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    registerCommands(context);
    await cacheOpenDocuments();
    registerCodeActionProvider(context);
    registerEventListeners(context);
    pollExtensionsToSetLanguageServer();
    logActivation(context);
}

export function deactivate(): void {
    if (languageServerPollTimer !== undefined) {
        clearInterval(languageServerPollTimer);
        languageServerPollTimer = undefined;
    }
    disposables.forEach(disposable => disposable.dispose());
}

export function getMatchingHeaderSource(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
    return headerSourceCache.get(uri);
}

export { LanguageServer };

let languageServer = LanguageServer.unknown;

export function activeLanguageServer(): LanguageServer {
    return languageServer;
}

export function setActiveLanguageServer(): void {
    const previous = languageServer;

    if (vscode.extensions.getExtension(cpptoolsId)?.isActive && cfg.cpptoolsIntellisenseIsActive()) {
        languageServer = LanguageServer.cpptools;
        if (previous !== languageServer) {
            logger.logInfo(`Language server detected as ${cpptoolsId}.`);
        }
    } else if (vscode.extensions.getExtension(clangdId)?.isActive) {
        languageServer = LanguageServer.clangd;
        if (previous !== languageServer) {
            logger.logInfo(`Language server detected as ${clangdId}.`);
        }
    } else if (vscode.extensions.getExtension(cclsId)?.isActive) {
        languageServer = LanguageServer.ccls;
        if (previous !== languageServer) {
            logger.logInfo(`Language server detected as ${cclsId}.`);
        }
    } else {
        languageServer = LanguageServer.unknown;
    }
}

function registerCommands(context: vscode.ExtensionContext): void {
    Object.entries(commandHandlers).forEach(([command, handler]) => {
        context.subscriptions.push(vscode.commands.registerCommand(command, handler));
    });
}

async function cacheOpenDocuments(): Promise<void> {
    await Promise.all(
        vscode.workspace.textDocuments.map(document => onDidOpenTextDocument(document).catch(() => undefined))
    );
}

function registerCodeActionProvider(context: vscode.ExtensionContext): void {
    const documentSelector: vscode.DocumentSelector = [
        { scheme: 'file', language: 'c' },
        { scheme: 'file', language: 'cpp' }
    ];

    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider(
            documentSelector,
            codeActionProvider,
            CodeActionProvider.metadata
        )
    );
}

function registerEventListeners(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(document => {
            void onDidOpenTextDocument(document).catch(() => undefined);
        }),
        vscode.workspace.onDidCreateFiles(event => {
            void onDidCreateFiles(event).catch(() => undefined);
        }),
        vscode.workspace.onDidRenameFiles(event => {
            void onDidRenameFiles(event).catch(() => undefined);
        }),
        vscode.workspace.onDidChangeConfiguration(onDidChangeConfiguration),
        vscode.extensions.onDidChange(setActiveLanguageServer)
    );
}

function logActivation(context: vscode.ExtensionContext): void {
    logger.logInfo('C-mantic Modern extension activated.');
    void showMessageOnFeatureUpdate(context).catch(() => undefined);
}

async function onDidOpenTextDocument(document: vscode.TextDocument): Promise<void> {
    if (document.uri.scheme === 'file' && (document.languageId === 'c' || document.languageId === 'cpp')) {
        return headerSourceCache.add(document.uri);
    }
}

function isHeaderOrSourceFile(uri: vscode.Uri): boolean {
    if (uri.scheme !== 'file') {
        return false;
    }
    const ext = util.fileExtension(uri.fsPath).toLowerCase();
    const matchesExt = (extensions: string[]): boolean =>
        extensions.some(candidate => candidate.toLowerCase() === ext);
    return matchesExt(cfg.sourceExtensions(uri))
        || matchesExt(cfg.headerExtensions(uri))
        || matchesExt(cfg.moduleExtensions(uri));
}

async function onDidCreateFiles(event: vscode.FileCreateEvent): Promise<void> {
    await Promise.all(
        event.files.map(uri => {
            if (isHeaderOrSourceFile(uri)) {
                return headerSourceCache.add(uri);
            }
            return undefined;
        })
    );
}

async function onDidRenameFiles(event: vscode.FileRenameEvent): Promise<void> {
    await Promise.all(
        event.files.map(({ newUri }) => {
            if (isHeaderOrSourceFile(newUri)) {
                return headerSourceCache.add(newUri);
            }
            return undefined;
        })
    );
}

function onDidChangeConfiguration(event: vscode.ConfigurationChangeEvent): void {
    if (event.affectsConfiguration(cfg.cpptoolsKey)) {
        setActiveLanguageServer();
    }
}

function pollExtensionsToSetLanguageServer(): void {
    setActiveLanguageServer();
    if (languageServer !== LanguageServer.unknown) {
        return;
    }

    if (languageServerPollTimer !== undefined) {
        clearInterval(languageServerPollTimer);
    }

    let attempts = 0;
    languageServerPollTimer = setInterval(() => {
        setActiveLanguageServer();
        if (languageServer !== LanguageServer.unknown || ++attempts > 30) {
            if (languageServerPollTimer !== undefined) {
                clearInterval(languageServerPollTimer);
                languageServerPollTimer = undefined;
            }
            if (attempts > 30 && languageServer === LanguageServer.unknown) {
                logger.logWarn('No language server detected after 30 seconds.');
            }
        }
    }, 1000);
}

const re_semver = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const versionKey = 'version';
const releaseNotesButton = 'View Release Notes';
const defaultReleaseNotesUrl = 'https://github.com/himanvic/cmantic-modern/releases';

function parseMajorMinor(version: string): [number, number] | undefined {
    const match = version.match(re_semver);
    if (!match) {
        return undefined;
    }
    return [Number(match[1]), Number(match[2])];
}

function getReleaseNotesUri(packageJSON: Record<string, unknown> | undefined): vscode.Uri {
    const homepage = typeof packageJSON?.homepage === 'string' ? packageJSON.homepage : undefined;
    if (homepage && /^https?:\/\//.test(homepage)) {
        return vscode.Uri.parse(homepage);
    }
    return vscode.Uri.parse(defaultReleaseNotesUrl);
}

async function showMessageOnFeatureUpdate(context: vscode.ExtensionContext): Promise<void> {
      const packageJSON = vscode.extensions.getExtension(cmanticId)?.packageJSON as
        Record<string, unknown> | undefined;

    const currentVersion = packageJSON?.version;
    if (typeof currentVersion !== 'string') {
        return;
    }

    const currentParts = parseMajorMinor(currentVersion);
    if (!currentParts) {
        return;
    }

    const previousVersion = context.globalState.get<string>(versionKey);
    await context.globalState.update(versionKey, currentVersion);

    if (previousVersion !== undefined) {
        if (previousVersion === currentVersion) {
            return;
        }
        const previousParts = parseMajorMinor(previousVersion);
        if (previousParts) {
            const [prevMajor, prevMinor] = previousParts;
            const [currMajor, currMinor] = currentParts;
            if (prevMajor > currMajor || (prevMajor === currMajor && prevMinor >= currMinor)) {
                return;
            }
        }
    }

    const updateMessage =
        `C-mantic Modern v${currentVersion}: Added C++20/23 (operator<=>, std::formatter<T>, deducing this), `
        + 'C++ Modules (Add Import), draft C++26 syntax support, Windows CRLF/LF fixes, and clangd stability.';
    const selected = await vscode.window.showInformationMessage(updateMessage, releaseNotesButton);
    if (selected === releaseNotesButton) {
        await vscode.env.openExternal(getReleaseNotesUri(packageJSON));
    }
}
