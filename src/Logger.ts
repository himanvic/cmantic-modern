import * as vscode from 'vscode';
import * as cfg from './configuration';


export default class Logger extends vscode.Disposable {
    private readonly output: vscode.OutputChannel;
    private disposed = false;

    constructor(name: string) {
        super(() => {
            this.disposed = true;
            this.output.dispose();
        });
        this.output = vscode.window.createOutputChannel(name);
    }

    logInfo(message: string): void {
        if (!this.disposed) {
            this.output.appendLine(`[${this.getTimeString()}  Info] ${message}`);
        }
    }

    logWarn(message: string): void {
        if (!this.disposed) {
            this.output.appendLine(`[${this.getTimeString()}  Warn] ${message}`);
        }
    }

    logError(message: string): void {
        if (!this.disposed) {
            this.output.appendLine(`[${this.getTimeString()} Error] ${message}`);
        }
    }

    async alertInformation(message: string): Promise<void> {
        this.logInfo(message);
        if (cfg.alertLevel() === cfg.AlertLevel.Info) {
            await vscode.window.showInformationMessage(message);
        }
    }

    async alertWarning(message: string): Promise<void> {
        this.logWarn(message);
        if (cfg.alertLevel() >= cfg.AlertLevel.Warn) {
            await vscode.window.showWarningMessage(message);
        }
    }

    async alertError(message: string): Promise<void> {
        this.logError(message);
        await vscode.window.showErrorMessage(message);
    }

    private getTimeString(): string {
        const date = new Date();
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        const seconds = String(date.getSeconds()).padStart(2, '0');
        return `${hours}:${minutes}:${seconds}`;
    }
}
