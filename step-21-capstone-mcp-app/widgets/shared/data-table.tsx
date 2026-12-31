// Rows and columns: individual records, or a form's editable lines. For totals
// over groups that should be compared by eye, use Chart.

import type { ReactNode } from "react";
import { Panel, type PanelProps } from "./panel";

export type Column<Row> = {
  header: ReactNode;
  cell: (row: Row, index: number) => ReactNode;
  /** Class of the header cell, such as "num" to line numbers up. */
  headerClassName?: string;
  /** Class of the body cells. */
  className?: string;
};

export type TableData<Row> = {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row, index: number) => string | number;
  /** A totals row, one entry per column; the first is its heading. */
  footer?: ReactNode[];
};

export function DataTable<Row>({
  data,
  scroll = false,
  hideHeader = false,
  ...panel
}: PanelProps & { data: TableData<Row>; scroll?: boolean; hideHeader?: boolean }) {
  const { columns, rows, rowKey, footer } = data;
  const table = (
    <table className={scroll ? "data-table data-table-long" : "data-table"}>
      {!hideHeader && (
        <thead>
          <tr>
            {columns.map((column, i) => (
              <th key={i} scope="col" className={column.headerClassName}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
      )}
      <tbody>
        {rows.map((row, index) => (
          <tr key={rowKey(row, index)}>
            {columns.map((column, i) => (
              <td key={i} className={column.className}>
                {column.cell(row, index)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
      {footer && (
        <tfoot>
          <tr>
            {footer.map((cell, i) =>
              i === 0 ? (
                <th key={i} scope="row">
                  {cell}
                </th>
              ) : (
                <td key={i} className={columns[i]?.className}>
                  {cell}
                </td>
              ),
            )}
          </tr>
        </tfoot>
      )}
    </table>
  );
  return <Panel {...panel}>{scroll ? <div className="scroll">{table}</div> : table}</Panel>;
}
