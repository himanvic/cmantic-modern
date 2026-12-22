import * as util from './utility';
import SourceDocument from './SourceDocument';
import { Position, Range, TextLine } from 'vscode';


export interface PositionOptions {
    relativeTo?: Range;
    before?: boolean;
    after?: boolean;
    nextTo?: boolean;       // Signals to not put a blank line between.
    indent?: boolean;       // Signals that text should be indented relative to the positions line.
}

export class ProposedPosition extends Position {
    options: PositionOptions;

    constructor(position?: Position, options?: PositionOptions) {
        if (position) {
            super(position.line, position.character);
        } else {
            super(0, 0);
        }

        this.options = options ?? { };
    }

    formatTextToInsert(insertText: string, sourceDoc: SourceDocument): string {
        return formatTextToInsert(insertText, this, sourceDoc);
    }
}

export class TargetLocation {
    position: ProposedPosition;
    sourceDoc: SourceDocument;

    constructor(position: ProposedPosition, sourceDoc: SourceDocument) {
        this.position = position;
        this.sourceDoc = sourceDoc;
    }

    formatTextToInsert(insertText: string): string {
        return formatTextToInsert(insertText, this.position, this.sourceDoc);
    }
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampLine(line: number, lineCount: number): number {
    return Math.max(0, Math.min(line, Math.max(0, lineCount - 1)));
}

function formatTextToInsert(
    insertText: string, position: ProposedPosition, sourceDoc: SourceDocument
): string {
    const eol = util.endOfLine(sourceDoc);
    const indentUnit = util.indentation();

    // Indent text to match the relative position.
    const targetLineIndex = position.options.relativeTo
            ? position.options.relativeTo.start.line
            : position.line;
    const indentationLine = sourceDoc.lineAt(clampLine(targetLineIndex, sourceDoc.lineCount));
    const indentation = indentationLine.text.substring(0, indentationLine.firstNonWhitespaceCharacterIndex);

    const re_accessSpecifierIndent = new RegExp(
        `^([ \\t]*)${escapeRegExp(indentUnit)}(?=(?:public|protected|private)\\s*:(?!:))`
    );

    const formattedLines = insertText.replace(/\r\n|\r|\n/g, '\n').split('\n').map((line, index) => {
        if (line.length === 0) {
            return line;
        }

        let formattedLine = position.options.indent ? indentUnit + line : line;
        if (!position.options.before || index > 0) {
            formattedLine = indentation + formattedLine;
        }

        if (indentUnit.length > 0) {
            formattedLine = formattedLine.replace(re_accessSpecifierIndent, '$1');
        }

        return formattedLine;
    });

    insertText = formattedLines.join(eol);

    const nextLine = ((): TextLine | undefined => {
        if (position.options.after && position.line < sourceDoc.lineCount - 1) {
            return sourceDoc.lineAt(position.line + 1);
        } else if (position.options.before && position.line > 0 && position.line <= sourceDoc.lineCount) {
            return sourceDoc.lineAt(position.line - 1);
        }
        return undefined;
    }) ();

    const newLines = (position.options.nextTo || !nextLine
                  || (!nextLine.isEmptyOrWhitespace && position.options.after && !/^\s*}/.test(nextLine.text))
                  || (!nextLine.isEmptyOrWhitespace && position.options.before && !/{\s*$/.test(nextLine.text)))
            ? eol
            : eol + eol;

    if (position.options.after) {
        insertText = newLines + insertText;
    } else if (position.options.before) {
        insertText += newLines;
    }

    if (!position.options.before && position.line >= sourceDoc.lineCount - 1 && !insertText.endsWith(eol)) {
        insertText += eol;
    }

    if (position.options.before) {
        insertText += indentation;
    }

    return insertText;
}
