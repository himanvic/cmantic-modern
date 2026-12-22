import * as path from 'path';
import * as process from 'process';
import * as cp from 'child_process';
import { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath, runTests } from 'vscode-test';
import { disableExtensionsFlags, languageServerExtensionId } from './suite/helpers';


async function main(): Promise<void> {
    try {
        const rootPath = path.resolve(__dirname, '..', '..');
        const extensionTestsPath = path.join(__dirname, 'suite', 'index');
        const testWorkspacePath = path.join(rootPath, 'test', 'workspace');

        const executablePath = await downloadAndUnzipVSCode(process.env.CODE_VERSION);
        const cliPath = resolveCliPathFromVSCodeExecutablePath(executablePath);

        // Install a C/C++ language server extension needed to run tests.
        const isWindows = process.platform === 'win32';
        const cliCommand = isWindows ? `"${cliPath}"` : cliPath;
        const installResult = cp.spawnSync(cliCommand, ['--install-extension', languageServerExtensionId(), '--force'], {
            encoding: 'utf-8',
            stdio: 'inherit',
            shell: isWindows
        });
        if (installResult.error) {
            throw installResult.error;
        }

        await runTests({
            vscodeExecutablePath: executablePath,
            extensionDevelopmentPath: rootPath,
            extensionTestsPath: extensionTestsPath,
            launchArgs: [
                testWorkspacePath,
                '--user-data-dir',
                path.join(rootPath, '.test_data_dir'),
                ...disableExtensionsFlags()
            ],
            version: process.env.CODE_VERSION
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Failed to run tests: ${message}`);
        process.exit(1);
    }
}

void main();
