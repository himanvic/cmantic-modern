import * as vscode from 'vscode';
import * as path from 'path';
import * as cfg from './configuration';
import * as util from './utility';


interface CacheEntry {
    uri?: vscode.Uri;
    timestamp: number;
}

const NEGATIVE_CACHE_TTL_MS = 30000;
const MAX_FIND_FILES_RESULTS = 50;

export default class HeaderSourceCache {
    private readonly cache = new Map<string, CacheEntry>();
    private readonly pending = new Map<string, Promise<vscode.Uri | undefined>>();

    /**
     * Gets the matching header/source file from the cache. If not cached, searches for one in the
     * workspace, caches it (including negative results briefly), and returns it.
     */
    async get(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
        const key = uri.toString();
        const cached = this.cache.get(key);
        if (cached) {
            if (cached.uri) {
                if (await util.uriExists(cached.uri)) {
                    return cached.uri;
                }
                this.delete(uri, cached.uri);
            } else if (Date.now() - cached.timestamp < NEGATIVE_CACHE_TTL_MS) {
                return undefined;
            } else {
                this.cache.delete(key);
            }
        }

        return this.findAndSet(uri);
    }

    async add(uri: vscode.Uri): Promise<void> {
        this.cache.delete(uri.toString());
        await this.findAndSet(uri);
    }

    set(uri_a: vscode.Uri, uri_b: vscode.Uri): void {
        const now = Date.now();
        this.cache.set(uri_a.toString(), { uri: uri_b, timestamp: now });
        this.cache.set(uri_b.toString(), { uri: uri_a, timestamp: now });
    }

    delete(...uris: vscode.Uri[]): void {
        for (const uri of uris) {
            const key = uri.toString();
            const existing = this.cache.get(key);
            this.cache.delete(key);
            if (existing?.uri) {
                const reverseKey = existing.uri.toString();
                if (this.cache.get(reverseKey)?.uri?.toString() === key) {
                    this.cache.delete(reverseKey);
                }
            }
        }
    }

    clear(): void {
        this.cache.clear();
        this.pending.clear();
    }

    private findAndSet(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
        const key = uri.toString();
        const inFlight = this.pending.get(key);
        if (inFlight) {
            return inFlight;
        }

        const searchPromise = (async (): Promise<vscode.Uri | undefined> => {
            const matchingUri = await findMatchingHeaderSource(uri);
            if (matchingUri) {
                this.set(uri, matchingUri);
                return matchingUri;
            }

            this.cache.set(key, { uri: undefined, timestamp: Date.now() });
            return undefined;
        })().finally(() => {
            this.pending.delete(key);
        });

        this.pending.set(key, searchPromise);
        return searchPromise;
    }
}

async function findMatchingHeaderSource(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
        return undefined;
    }

    const extension = util.fileExtension(uri.fsPath).toLowerCase();
    const baseName = util.fileNameBase(uri.fsPath);
    const directory = path.dirname(uri.fsPath);
    const parentDirectory = path.dirname(directory);
    const headerExtensions = cfg.headerExtensions(workspaceFolder).map(ext => ext.toLowerCase());
    const sourceExtensions = cfg.sourceExtensions(workspaceFolder).map(ext => ext.toLowerCase());
    const moduleExtensions = cfg.moduleExtensions(workspaceFolder).map(ext => ext.toLowerCase());

    let targetExtensions: string[];
    if (headerExtensions.includes(extension) || moduleExtensions.includes(extension)) {
        targetExtensions = sourceExtensions;
    } else if (sourceExtensions.includes(extension)) {
        targetExtensions = [...headerExtensions, ...moduleExtensions];
    } else {
        return undefined;
    }

    if (targetExtensions.length === 0) {
        return undefined;
    }

    // Fast path: probe the current directory directly without spawning ripgrep.
    const sameDirMatch = await findInDirectory(directory, baseName, targetExtensions);
    if (sameDirMatch) {
        return sameDirMatch;
    }

    const escapedBaseName = baseName.replace(/[[\]{}*?]/g, '\\$&');
    const globPattern = targetExtensions.length === 1
            ? `**/${escapedBaseName}.${targetExtensions[0]}`
            : `**/${escapedBaseName}.{${targetExtensions.join(',')}}`;
    const excludeGlobPattern = cfg.searchExcludeGlobPattern(workspaceFolder);

    // Only search parentDirectory if it stays strictly inside the workspace folder.
    if (isStrictSubdirectory(parentDirectory, workspaceFolder.uri.fsPath)) {
        const parentDirPattern = new vscode.RelativePattern(parentDirectory, globPattern);
        const parentDirUris = await vscode.workspace.findFiles(
                parentDirPattern, excludeGlobPattern, MAX_FIND_FILES_RESULTS
        );
        const bestParentMatch = findBestMatchingUri(directory, parentDirUris);
        if (bestParentMatch) {
            return bestParentMatch;
        }
    }

    const workspacePattern = new vscode.RelativePattern(workspaceFolder, globPattern);
    const workspaceUris = await vscode.workspace.findFiles(
            workspacePattern, excludeGlobPattern, MAX_FIND_FILES_RESULTS
    );
    return findBestMatchingUri(directory, workspaceUris);
}

async function findInDirectory(
    directory: string,
    baseName: string,
    targetExtensions: string[]
): Promise<vscode.Uri | undefined> {
    for (const ext of targetExtensions) {
        const candidateUri = vscode.Uri.file(path.join(directory, `${baseName}.${ext}`));
        if (await util.uriExists(candidateUri)) {
            return candidateUri;
        }
    }
    return undefined;
}

function isStrictSubdirectory(candidate: string, workspaceRoot: string): boolean {
    const relative = path.relative(workspaceRoot, candidate);
    return relative.length > 0
        && relative !== '..'
        && !relative.startsWith('..' + path.sep)
        && !path.isAbsolute(relative);
}

function findBestMatchingUri(directoryToCompare: string, uris: vscode.Uri[]): vscode.Uri | undefined {
    let bestMatch: vscode.Uri | undefined;
    let smallestDiff: number | undefined;

    for (const uri of uris) {
        if (uri.scheme !== 'file') {
            continue;
        }

        const diff = util.compareDirectoryPaths(path.dirname(uri.fsPath), directoryToCompare);
        if (smallestDiff === undefined || diff < smallestDiff) {
            smallestDiff = diff;
            bestMatch = uri;
        }
    }

    return bestMatch;
}
