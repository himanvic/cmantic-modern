import * as vscode from 'vscode';


const closeButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('close'),
    tooltip: 'Close (Escape)'
};

export interface QuickPickOptions<T extends vscode.QuickPickItem = vscode.QuickPickItem> {
    title: string;  // Required (Must not be empty)
    matchOnDescription?: boolean;
    matchOnDetail?: boolean;
    placeHolder?: string;
    ignoreFocusOut?: boolean;
    value?: string;
    onDidChangeValue?(value: string, quickPick: vscode.QuickPick<T>): unknown;
    buttons?: ReadonlyArray<vscode.QuickInputButton>;
    onDidTriggerButton?(button: vscode.QuickInputButton, quickPick: vscode.QuickPick<T>): unknown;
    onWillAccept?(quickPick: vscode.QuickPick<T>): boolean;
}

export interface SingleQuickPickOptions<
    T extends vscode.QuickPickItem = vscode.QuickPickItem
> extends QuickPickOptions<T> {
    onDidChangeSelection?(item: T | undefined, quickPick: vscode.QuickPick<T>): unknown;
}

export function showSingleQuickPick<T extends vscode.QuickPickItem>(
    items: T[], options: SingleQuickPickOptions<T>, token?: vscode.CancellationToken
): Promise<T | undefined> {
    if (token?.isCancellationRequested) {
        return Promise.resolve(undefined);
    }

    const qp = vscode.window.createQuickPick<T>();
    setSharedQuickPickOptions(qp, options);
    qp.canSelectMany = false;
    qp.items = items;

    return new Promise(resolve => {
        let settled = false;
        const finish = (result: T | undefined): void => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };

        const disposables: vscode.Disposable[] = [
            qp,
            qp.onDidAccept(() => {
                const accepted = options.onWillAccept ? options.onWillAccept(qp) : true;
                if (accepted) {
                    finish(qp.selectedItems[0]);
                    qp.hide();
                }
            }),
            qp.onDidHide(() => {
                disposables.forEach(disposable => disposable.dispose());
                finish(undefined);
            }),
            qp.onDidTriggerButton(button => {
                if (button === closeButton) {
                    qp.hide();
                    return;
                }
                if (options.onDidTriggerButton) {
                    options.onDidTriggerButton(button, qp);
                }
            })
        ];

        const onDidChangeValue = options.onDidChangeValue;
        if (onDidChangeValue) {
            disposables.push(qp.onDidChangeValue(value => {
                onDidChangeValue(value, qp);
            }));
        }

        const onDidChangeSelection = options.onDidChangeSelection;
        if (onDidChangeSelection) {
            disposables.push(qp.onDidChangeSelection(selectedItems => {
                onDidChangeSelection(selectedItems[0], qp);
            }));
        }

        if (token) {
            disposables.push(token.onCancellationRequested(() => qp.hide()));
        }

        qp.show();
        qp.value = options.value ?? '';
    });
}

export interface MultiQuickPickOptions<
    T extends vscode.QuickPickItem = vscode.QuickPickItem
> extends QuickPickOptions<T> {
    onDidChangeSelection?(items: T[], quickPick: vscode.QuickPick<T>): unknown;
}

export function showMultiQuickPick<T extends vscode.QuickPickItem>(
    items: T[], options: MultiQuickPickOptions<T>, token?: vscode.CancellationToken
): Promise<T[] | undefined> {
    if (token?.isCancellationRequested) {
        return Promise.resolve(undefined);
    }

    const qp = vscode.window.createQuickPick<T>();
    setSharedQuickPickOptions(qp, options);
    qp.canSelectMany = true;
    qp.items = items;
    qp.selectedItems = qp.items.filter(item => item.picked);

    return new Promise(resolve => {
        let settled = false;
        const finish = (result: T[] | undefined): void => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };

        const disposables: vscode.Disposable[] = [
            qp,
            qp.onDidAccept(() => {
                const accepted = options.onWillAccept ? options.onWillAccept(qp) : true;
                if (accepted) {
                    finish(qp.selectedItems.slice());
                    qp.hide();
                }
            }),
            qp.onDidHide(() => {
                disposables.forEach(disposable => disposable.dispose());
                finish(undefined);
            }),
            qp.onDidTriggerButton(button => {
                if (button === closeButton) {
                    qp.hide();
                    return;
                }
                if (options.onDidTriggerButton) {
                    options.onDidTriggerButton(button, qp);
                }
            })
        ];

        const onDidChangeValue = options.onDidChangeValue;
        if (onDidChangeValue) {
            disposables.push(qp.onDidChangeValue(value => {
                onDidChangeValue(value, qp);
            }));
        }

        const onDidChangeSelection = options.onDidChangeSelection;
        if (onDidChangeSelection) {
            disposables.push(qp.onDidChangeSelection(selectedItems => {
                onDidChangeSelection(selectedItems.slice(), qp);
            }));
        }

        if (token) {
            disposables.push(token.onCancellationRequested(() => qp.hide()));
        }

        qp.show();
        qp.value = options.value ?? '';
    });
}

function setSharedQuickPickOptions<T extends vscode.QuickPickItem>(
    qp: vscode.QuickPick<T>, options: QuickPickOptions<T>
): void {
    qp.matchOnDescription = !!options.matchOnDescription;
    qp.matchOnDetail = !!options.matchOnDetail;
    qp.placeholder = options.placeHolder;
    qp.ignoreFocusOut = !!options.ignoreFocusOut;
    qp.title = options.title;
    qp.buttons = options.buttons ? [...options.buttons, closeButton] : [closeButton];
}
