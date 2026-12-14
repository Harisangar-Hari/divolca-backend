// src/reports/report-pdf.util.ts
// One table layout for every report PDF: full page width, fixed columns,
// right aligned money, text cut with "..." and a footer on every page.
import PDFDocument from 'pdfkit';

export type PdfAlign = 'left' | 'center' | 'right';

export interface PdfColumn {
    label: string;
    /** Relative width. The widths are scaled to fill the page. */
    weight: number;
    align?: PdfAlign;
}

export interface PdfTableOptions {
    title: string;
    /** Line under the title, for example the filters used. */
    subtitle?: string;
    /** Values shown on one line above the table. */
    summary?: string[];
    columns: PdfColumn[];
    rows: string[][];
    /** Bold rows after the data, for example the totals. */
    footerRows?: string[][];
    emptyText?: string;
    footerText?: string;
}

const MARGIN = 30;
const ROW_HEIGHT = 15;
const HEADER_HEIGHT = 17;
const PAD = 4;

export function renderTablePDF(options: PdfTableOptions): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({
            size: 'A4',
            layout: 'landscape',
            margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
            bufferPages: true,
        });

        const chunks: Buffer[] = [];
        doc.on('data', (chunk: Buffer) => chunks.push(chunk));
        doc.on('end', () => {
            const buffer = Buffer.concat(chunks);
            if (buffer.length === 0) {
                reject(new Error('Generated PDF is empty'));
                return;
            }
            if (buffer.slice(0, 4).toString() !== '%PDF') {
                reject(new Error('Invalid PDF format'));
                return;
            }
            resolve(buffer);
        });
        doc.on('error', (error: Error) => reject(error));

        try {
            const pageWidth = doc.page.width;
            const pageHeight = doc.page.height;
            const left = MARGIN;
            const contentWidth = pageWidth - MARGIN * 2;

            // Title and generated date
            doc.font('Helvetica-Bold').fontSize(17).fillColor('#2447C7');
            doc.text(options.title, left, MARGIN, { width: contentWidth, align: 'center' });

            doc.font('Helvetica').fontSize(9).fillColor('#47547A');
            if (options.subtitle) {
                doc.text(options.subtitle, left, doc.y + 3, {
                    width: contentWidth,
                    align: 'center',
                });
            }

            const stamp = new Date().toLocaleString('en-GB', {
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            });
            doc.text(`Generated: ${stamp}`, left, doc.y + 2, {
                width: contentWidth,
                align: 'center',
            });

            let y = doc.y + 12;

            // Summary values share one baseline
            const summary = options.summary || [];
            if (summary.length > 0) {
                const slot = contentWidth / summary.length;
                doc.font('Helvetica').fontSize(8.5).fillColor('#0F1B33');
                summary.forEach((text, index) => {
                    doc.text(text, left + index * slot, y, {
                        width: slot - 4,
                        lineBreak: false,
                    });
                });
                y += 18;
            }

            // Columns scaled to fill the page
            const totalWeight = options.columns.reduce(
                (sum, column) => sum + (column.weight || 1),
                0,
            );
            const widths = options.columns.map(
                (column) => ((column.weight || 1) / totalWeight) * contentWidth,
            );
            const columnX: number[] = [];
            let cursorX = left;
            widths.forEach((width) => {
                columnX.push(cursorX);
                cursorX += width;
            });

            const fit = (value: string, maxWidth: number) => {
                const text = String(value ?? '-');
                if (doc.widthOfString(text) <= maxWidth) return text;
                let cut = text;
                while (cut.length > 1 && doc.widthOfString(`${cut}...`) > maxWidth) {
                    cut = cut.slice(0, -1);
                }
                return `${cut}...`;
            };

            const drawCell = (
                text: string,
                x: number,
                width: number,
                align: PdfAlign,
                cellY: number,
            ) => {
                const textWidth = doc.widthOfString(text);
                let textX = x + PAD;
                if (align === 'right') {
                    textX = x + width - PAD - textWidth;
                } else if (align === 'center') {
                    textX = x + (width - textWidth) / 2;
                }
                doc.text(text, textX, cellY, { lineBreak: false });
            };

            let pageTop = y;

            const drawHeaderRow = () => {
                doc.rect(left, y, contentWidth, HEADER_HEIGHT).fill('#2F5BE8');
                doc.font('Helvetica-Bold').fontSize(8).fillColor('#FFFFFF');
                options.columns.forEach((column, index) => {
                    drawCell(
                        column.label,
                        columnX[index],
                        widths[index],
                        column.align || 'left',
                        y + 5,
                    );
                });
                y += HEADER_HEIGHT;
            };

            const drawFrame = (fromY: number, toY: number) => {
                doc.strokeColor('#C7D2E5');
                doc.lineWidth(0.5);
                columnX.forEach((x, index) => {
                    if (index === 0) return;
                    doc.moveTo(x, fromY).lineTo(x, toY).stroke();
                });
                doc.rect(left, fromY, contentWidth, Math.max(toY - fromY, 1)).stroke();
            };

            const bottomLimit = pageHeight - 44;

            const newPageIfNeeded = () => {
                if (y + ROW_HEIGHT <= bottomLimit) return;
                drawFrame(pageTop, y);
                doc.addPage();
                pageTop = MARGIN;
                y = MARGIN;
                drawHeaderRow();
            };

            const drawRow = (
                cells: string[],
                bold: boolean,
                shade?: string,
                color = '#0F1B33',
            ) => {
                newPageIfNeeded();
                if (shade) {
                    doc.rect(left, y, contentWidth, ROW_HEIGHT).fill(shade);
                }
                doc.font(bold ? 'Helvetica-Bold' : 'Helvetica')
                    .fontSize(7.5)
                    .fillColor(color);
                options.columns.forEach((column, index) => {
                    const cell = cells[index] ?? '';
                    drawCell(
                        fit(cell, widths[index] - PAD * 2),
                        columnX[index],
                        widths[index],
                        column.align || 'left',
                        y + 4,
                    );
                });
                y += ROW_HEIGHT;
            };

            drawHeaderRow();
            doc.font('Helvetica').fontSize(7.5);

            if (options.rows.length === 0) {
                const empty = options.columns.map((_, index) =>
                    index === 0 ? options.emptyText || 'No records found' : '-',
                );
                drawRow(empty, false);
            } else {
                options.rows.forEach((row, index) => {
                    drawRow(row, false, index % 2 === 0 ? '#F3F6FF' : undefined);
                });
            }

            (options.footerRows || []).forEach((row) => {
                drawRow(row, true, '#DEE7FF', '#0F1B33');
            });

            drawFrame(pageTop, y);

            // Footer on every page with the right page numbers
            const range = doc.bufferedPageRange();
            const totalPages = range.count;
            const footerText = options.footerText || 'Generated by Divolca POS';
            for (let index = 0; index < totalPages; index++) {
                doc.switchToPage(range.start + index);
                doc.page.margins.bottom = 0;
                doc.font('Helvetica').fontSize(8).fillColor('#8A97B8');
                doc.text(
                    `${footerText} | Page ${index + 1} of ${totalPages}`,
                    left,
                    pageHeight - 24,
                    { width: contentWidth, align: 'center', lineBreak: false },
                );
            }

            doc.end();
        } catch (error) {
            reject(error as Error);
        }
    });
}
