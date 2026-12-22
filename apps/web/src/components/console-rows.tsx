export type ConsoleRow = { id: number | string; time: string; tag: string; severity: string; message: string }

export function ConsoleRows({ rows }: { rows: ConsoleRow[] }) {
  return <>{rows.map((entry) => <div className="console-line" key={entry.id}>
    <time>{entry.time}</time><span className={`console-level level-${entry.severity}`}>{entry.tag}</span><span>{entry.message}</span>
  </div>)}</>
}
