// "Today" for the operation is always Europe/Berlin-local, regardless of the
// server's or the browser's own timezone — dueDates are date-only strings
// (YYYY-MM-DD) and must be compared against the same local calendar day.
export function todayInBerlin(): string {
	// en-CA formats as YYYY-MM-DD, matching the dueDate storage format.
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
}

const berlinParts = new Intl.DateTimeFormat('en-GB', {
	timeZone: 'Europe/Berlin',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	hourCycle: 'h23'
});

// ISO-Zeitstempel (UTC) als 'YYYY-MM-DD HH:mm' in Europe/Berlin; reine Datumswerte
// (YYYY-MM-DD) bleiben unverändert.
export function formatBerlin(iso: string): string {
	if (iso.length <= 10) return iso;
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const p: Record<string, string> = {};
	for (const part of berlinParts.formatToParts(d)) p[part.type] = part.value;
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
