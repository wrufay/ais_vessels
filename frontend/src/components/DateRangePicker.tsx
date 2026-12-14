const dateInputClass =
  "bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 [color-scheme:light] dark:[color-scheme:dark] border border-transparent rounded-sm px-2 py-2 text-xs focus:outline-none focus:bg-white dark:focus:bg-slate-900 focus:border-[#98c1d9] focus:ring-2 focus:ring-[#98c1d9]/20 transition";

// Start and End date boxes side by side (values are YYYY-MM-DD strings).
// Used by the Tracks, Regions and Moorings panels.
function DateRangePicker({
  start,
  end,
  onStartChange,
  onEndChange,
  className = "mb-4",
}: {
  start: string;
  end: string;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  className?: string;
}) {
  return (
    <div className={`grid grid-cols-2 gap-2 ${className}`}>
      <label className="flex flex-col gap-1">
        <span className="text-slate-400 dark:text-slate-500 text-xs font-medium font-geologica uppercase tracking-wide">
          Start
        </span>
        <input
          type="date"
          className={dateInputClass}
          value={start}
          onChange={(e) => onStartChange(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-slate-400 dark:text-slate-500 text-xs font-medium font-geologica uppercase tracking-wide">
          End
        </span>
        <input
          type="date"
          className={dateInputClass}
          value={end}
          onChange={(e) => onEndChange(e.target.value)}
        />
      </label>
    </div>
  );
}

export default DateRangePicker;
