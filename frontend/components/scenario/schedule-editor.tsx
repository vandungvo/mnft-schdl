"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, Clock, Info, Loader2, Lock, LockOpen, Redo2, RotateCcw, Save, Sparkles, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { Field, Hint, Panel } from "@/components/blocks";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { WorkspaceCtx } from "@/components/decision/sections";
import { useI18n } from "@/components/i18n-provider";
import { ScheduleGantt } from "@/components/schedule-gantt";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ApiError, apiErrorMessage, optimizeScheduleEdit, previewScheduleEdit, saveScheduleEdit } from "@/lib/api";
import { activeShifts, deliveriesOf, fmtCost, fmtN, hours, opsCostOf, type Alternative } from "@/lib/decision";
import { formatClock, formatDay, formatDuration, formatHour, itemLabel, nowMinute, productLabel, runLabel, stageLabel } from "@/lib/format";
import type { ScheduleEditIssue, ScheduleEditRequest, ScheduleOperation, SchedulingInputV5 } from "@/lib/types";
import { cn } from "@/lib/utils";

/* Planner in the loop (APS pattern: manual sequencing + automatic re-timing + live impact).
   The planner says what goes where and in which order; the backend rebuilds the times, runs the
   independent validator and scores the result. Nothing is stored until "Save as a new option". */

interface Plan {
  sequence: Record<string, string[]>;
  moved: string[];
  notBefore: Record<string, number>;
  /** Runs locked for "optimise the rest": they keep machine and time exactly. */
  locked: string[];
  /** What the planner did, newest last (shown as the edit log). */
  log: string[];
}

function sequenceOf(operations: ScheduleOperation[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const op of [...operations].sort((a, b) => a.block_start - b.block_start)) (out[op.machine] ??= []).push(op.lot);
  return out;
}

/** Horizon minute <-> value of a datetime-local input, in the factory's clock (the origin's offset). */
function useClock(origin: string) {
  const base = Date.parse(`${origin.slice(0, 16)}Z`);
  return {
    toInput: (minute: number) => new Date(base + minute * 60_000).toISOString().slice(0, 16),
    fromInput: (value: string) => Math.round((Date.parse(`${value}Z`) - base) / 60_000),
  };
}

export function ScheduleEditor({ ctx, base, onCancel, onSaved, onQueued }: {
  ctx: WorkspaceCtx; base: Alternative; onCancel: () => void; onSaved: (runId: string) => void;
  /** A re-optimisation was queued (the editor closes; the run shows up among the options when solved). */
  onQueued: (runId: string) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const input = ctx.input as SchedulingInputV5;
  const clock = useClock(ctx.origin);
  const initial = useMemo<Plan>(() => ({ sequence: sequenceOf(base.run.operations), moved: [], notBefore: {}, locked: [], log: [] }), [base]);
  const [state, setState] = useState<{ past: Plan[]; present: Plan; future: Plan[] }>({ past: [], present: initial, future: [] });
  const [compact, setCompact] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [optimizeOpen, setOptimizeOpen] = useState(false);
  const plan = state.present;
  // Locks alone do not change the schedule: they only matter for "optimise the rest".
  const dirty = compact || plan.moved.length > 0 || Object.keys(plan.notBefore).length > 0 || state.past.some((p) => p.moved.length || Object.keys(p.notBefore).length);

  // Leaving the page (reload, close, typed URL) with unsaved edits asks first.
  useEffect(() => {
    if (!dirty) return;
    const onLeave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [dirty]);

  const apply = useCallback((next: (plan: Plan) => Plan | null) => {
    setState((current) => {
      const value = next(current.present);
      return value ? { past: [...current.past, current.present], present: value, future: [] } : current;
    });
  }, []);
  const undo = useCallback(() => setState((s) => (s.past.length ? { past: s.past.slice(0, -1), present: s.past[s.past.length - 1], future: [s.present, ...s.future] } : s)), []);
  const redo = useCallback(() => setState((s) => (s.future.length ? { past: [...s.past, s.present], present: s.future[0], future: s.future.slice(1) } : s)), []);

  // Ctrl/⌘+Z, Ctrl/⌘+Shift+Z or Ctrl+Y, Esc — the shortcuts of every editor.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "z") { event.preventDefault(); if (event.shiftKey) redo(); else undo(); }
      else if (mod && event.key.toLowerCase() === "y") { event.preventDefault(); redo(); }
      else if (event.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  const request: ScheduleEditRequest = useMemo(() => ({ sequence: plan.sequence, moved: plan.moved, not_before: plan.notBefore, compact }), [plan, compact]);
  const preview = useQuery({
    queryKey: ["edit-preview", base.id, JSON.stringify(request)],
    queryFn: ({ signal }) => previewScheduleEdit(base.id, request, signal),
    enabled: dirty,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  });
  const result = dirty ? preview.data : undefined;
  const operations = result?.operations.length ? result.operations : base.run.operations;
  const changed = useMemo(() => new Set(result?.changes.map((c) => c.run) ?? []), [result]);
  // Of the edited schedule, so "colour by lateness" and the delivery marks follow every drag.
  const deliveries = useMemo(() => deliveriesOf(input, operations), [input, operations]);
  const opOf = (lot: string) => operations.find((op) => op.lot === lot) ?? base.run.operations.find((op) => op.lot === lot);
  const original = (lot: string) => base.run.operations.find((op) => op.lot === lot);

  const runOf = (lot: string) => input.runs.find((run) => run.id === lot);
  const eligible = (lot: string) => {
    const run = runOf(lot);
    return run ? Object.entries(input.machines).filter(([, spec]) => spec.stage === run.stage && run.item in spec.minutes_per_unit).map(([id]) => id) : [];
  };
  const machineOf = (lot: string) => Object.keys(plan.sequence).find((m) => plan.sequence[m].includes(lot)) ?? null;

  /* ---------- edits ---------- */
  const moveTo = (lot: string, machine: string, index: number | null, note: string, notBefore?: number) => apply((p) => {
    const from = Object.keys(p.sequence).find((m) => p.sequence[m].includes(lot));
    if (!from) return null;
    const sequence = { ...p.sequence, [from]: p.sequence[from].filter((id) => id !== lot) };
    const list = [...(sequence[machine] ?? [])];
    list.splice(index ?? list.length, 0, lot);
    sequence[machine] = list;
    return { ...p, sequence, moved: [...new Set([...p.moved, lot])], notBefore: notBefore == null ? p.notBefore : { ...p.notBefore, [lot]: notBefore }, log: [...p.log, note] };
  });
  const step = (lot: string, delta: -1 | 1) => {
    const machine = machineOf(lot);
    if (!machine) return;
    const index = plan.sequence[machine].indexOf(lot);
    const next = index + delta;
    if (next < 0 || next >= plan.sequence[machine].length) return;
    const other = plan.sequence[machine][next];
    moveTo(lot, machine, next, delta < 0 ? t(`${lot} làm trước ${other}`, `${lot} before ${other}`) : t(`${lot} làm sau ${other}`, `${lot} after ${other}`));
  };
  const toggleLock = (lot: string) => apply((p) => {
    const on = p.locked.includes(lot);
    return { ...p, locked: on ? p.locked.filter((id) => id !== lot) : [...p.locked, lot], log: [...p.log, on ? t(`${lot}: mở khoá`, `${lot}: unlocked`) : t(`${lot}: khoá`, `${lot}: locked`)] };
  });
  // L locks / unlocks the selected run.
  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "l") { event.preventDefault(); toggleLock(selected); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const setNotBefore = (lot: string, minute: number | null) => apply((p) => {
    const notBefore = { ...p.notBefore };
    if (minute == null) delete notBefore[lot]; else notBefore[lot] = Math.max(0, minute);
    return { ...p, notBefore, log: [...p.log, minute == null ? t(`${lot}: bỏ giờ sớm nhất`, `${lot}: earliest start cleared`) : t(`${lot}: không trước ${formatClock(ctx.origin, minute)}`, `${lot}: not before ${formatClock(ctx.origin, minute)}`)] };
  });
  const onDrop = (lot: string, machine: string, dropped: number) => {
    // Place it among the target machine's runs by time; the drop time becomes its earliest start (inside the period).
    const minute = Math.min(dropped, base.run.horizon_minutes - 15);
    const list = (plan.sequence[machine] ?? []).filter((id) => id !== lot);
    const index = list.filter((id) => (opOf(id)?.block_start ?? 0) < minute).length;
    const from = machineOf(lot);
    moveTo(lot, machine, index, from !== machine ? t(`${lot}: ${from} → ${machine}, từ ${formatClock(ctx.origin, minute)}`, `${lot}: ${from} → ${machine}, from ${formatClock(ctx.origin, minute)}`)
      : t(`${lot}: dời tới ${formatClock(ctx.origin, minute)}`, `${lot}: moved to ${formatClock(ctx.origin, minute)}`), minute);
    setSelected(lot);
  };

  /* ---------- save ---------- */
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const save = useMutation({
    mutationFn: () => saveScheduleEdit(base.id, { ...request, label: label.trim() || null, note: note.trim() || null }),
    onSuccess: async (run) => {
      setSaveOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["dataset-runs"] });
      onSaved(run.id);
    },
  });
  const canSave = Boolean(result?.valid && result.changes.length && !preview.isFetching);
  const canOptimize = !preview.isFetching && (!dirty || Boolean(result?.valid));
  const locked = useMemo(() => new Set(plan.locked), [plan.locked]);

  const sel = selected ? opOf(selected) : null;
  // A run dropped where it cannot start slides to its first valid slot, which may be its old place: say so and why.
  const slip = (() => {
    const wanted = selected ? plan.notBefore[selected] : undefined;
    if (!sel || wanted == null || !result?.valid || preview.isFetching || sel.block_start - wanted < 15) return null;
    const before = operations.find((op) => op.machine === sel.machine && op.lot !== sel.lot && op.end === sel.block_start);
    // A run never spans a shift break. Blame the break only when it alone explains the wait: dropped at that time, the run would have run into it.
    const day = Math.floor(sel.block_start / 1440) * 1440;
    const pause = sel.shift ? Object.values(input.shift_template).flatMap((shift) => shift.breaks ?? []).map(([a, b]) => [day + a, day + b] as const)
      .find(([a, b]) => b === sel.block_start && wanted < b && wanted + sel.end - sel.block_start > a) : undefined;
    const was = original(sel.lot);
    return { op: sel, wanted, before, pause, from: was?.machine ?? sel.machine, unmoved: Boolean(was && was.machine === sel.machine && was.block_start === sel.block_start) };
  })();
  // Shifts the edit closes or opens: usually where its cost change comes from.
  const shiftChanges = useMemo(() => {
    if (!result?.operations.length) return { closed: [], opened: [] };
    const key = (s: { machine: string; shift: string }) => `${s.machine}|${s.shift}`;
    const before = activeShifts(input, base.run.operations), after = activeShifts(input, result.operations);
    const was = new Set(before.map(key)), is = new Set(after.map(key));
    const name = (s: { machine: string; start: number; end: number }) => `${s.machine} ${formatHour(ctx.origin, s.start)}–${formatHour(ctx.origin, s.end)} ${formatDay(ctx.origin, s.start)}`;
    return { closed: before.filter((s) => !is.has(key(s))).map(name), opened: after.filter((s) => !was.has(key(s))).map(name) };
  }, [result, input, base, ctx.origin]);
  const delta = result?.metrics ? {
    late: (result.metrics.total_tardiness ?? 0) - (base.metrics.total_tardiness ?? 0),
    cost: opsCostOf(result.metrics, ctx.weights) - opsCostOf(base.metrics, ctx.weights),
    shortfall: (result.metrics.safety_shortfall ?? 0) - (base.metrics.safety_shortfall ?? 0),
  } : null;
  return (
    <div className="grid min-w-0 gap-4">
      <EditorBar
        title={<>{t("Đang sửa", "Editing")} <b>{ctx.displayName(base.id)}</b></>}
        dirty={dirty} canUndo={state.past.length > 0} canRedo={state.future.length > 0} canSave={canSave}
        summary={dirty ? <div className="grid gap-1">
          <EditSummary checking={preview.isFetching} valid={result?.valid ?? null} delta={delta} />
          {slip && <SlipNote {...slip} origin={ctx.origin} />}
        </div> : null}
        compact={compact} onCompact={setCompact}
        onUndo={undo} onRedo={redo} onReset={() => { setState({ past: [], present: initial, future: [] }); setCompact(false); }}
        canOptimize={canOptimize} onOptimize={() => setOptimizeOpen(true)}
        onCancel={() => (dirty ? setLeaveOpen(true) : onCancel())} onSave={() => { setLabel(""); setNote(""); save.reset(); setSaveOpen(true); }} />

      <Impact ctx={ctx} base={base} metrics={result?.metrics ?? null} checking={dirty && preview.isFetching} />
      <Status dirty={dirty} loading={preview.isFetching && !result} error={preview.error} issues={result?.issues ?? []} valid={result?.valid ?? true} origin={ctx.origin} onSelect={setSelected} />
      {dirty && result?.valid && (shiftChanges.closed.length > 0 || shiftChanges.opened.length > 0) && (
        <p className="rounded-lg border bg-surface-2 px-3 py-2 text-sm">
          {shiftChanges.closed.length > 0 && <>{t(`Bản sửa tắt ${shiftChanges.closed.length} ca`, `The edit closes ${shiftChanges.closed.length} shift(s)`)}: <b>{shiftChanges.closed.slice(0, 4).join("; ")}</b>{shiftChanges.closed.length > 4 ? "…" : ""}. </>}
          {shiftChanges.opened.length > 0 && <>{t(`Mở thêm ${shiftChanges.opened.length} ca`, `Opens ${shiftChanges.opened.length} more shift(s)`)}: <b>{shiftChanges.opened.slice(0, 4).join("; ")}</b>{shiftChanges.opened.length > 4 ? "…" : ""}. </>}
          {delta && delta.cost !== 0 && <span className={delta.cost < 0 ? "text-success" : "text-warning"}>{delta.cost < 0 ? t(`Chi phí vận hành giảm ${fmtCost(-delta.cost)}.`, `Operating cost down ${fmtCost(-delta.cost)}.`) : t(`Chi phí vận hành tăng ${fmtCost(delta.cost)}.`, `Operating cost up ${fmtCost(delta.cost)}.`)}</span>}
        </p>
      )}

      <div className="grid min-w-0 gap-4 2xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel flush className="min-w-0">
          <ScheduleGantt operations={operations} input={ctx.input} origin={ctx.origin} horizon={base.run.horizon_minutes} deliveries={deliveries}
            compare={dirty ? { operations: base.run.operations, label: t("bản gốc", "the original"), original: true } : null}
            edit={{ selected, changed, locked, onSelect: setSelected, onDrop, canDrop: (lot, machine) => eligible(lot).includes(machine) }} />
        </Panel>
        <div className="grid content-start gap-4">
          {sel ? <RunPanel key={sel.lot} op={sel} original={original(sel.lot)} origin={ctx.origin} horizon={base.run.horizon_minutes} plan={plan} eligible={eligible(sel.lot)} clock={clock}
            onClose={() => setSelected(null)} onMachine={(machine) => {
              const list = (plan.sequence[machine] ?? []).filter((id) => id !== sel.lot);
              const index = list.filter((id) => (opOf(id)?.block_start ?? 0) < sel.block_start).length;
              moveTo(sel.lot, machine, index, t(`${sel.lot}: ${machineOf(sel.lot)} → ${machine}`, `${sel.lot}: ${machineOf(sel.lot)} → ${machine}`));
            }}
            onStep={(delta) => step(sel.lot, delta)} onNotBefore={(minute) => setNotBefore(sel.lot, minute)}
            locked={locked.has(sel.lot)} onLock={() => toggleLock(sel.lot)} />
            : <Panel title={t("Cách sửa", "How to edit")}>
              <ul className="grid gap-1.5 text-sm text-muted-foreground">
                <li>• {t("Kéo một thanh sang máy khác (cùng công đoạn) hoặc sang giờ khác.", "Drag a bar to another machine (same stage) or another time.")}</li>
                <li>• {t("Hoặc bấm một thanh để đổi máy, đổi thứ tự, đặt giờ sớm nhất.", "Or click a bar to change its machine, its order or its earliest start.")}</li>
                <li>• {t("Hệ thống tự xếp lại giờ, kiểm tra và tính lại KPI sau mỗi thay đổi.", "Times are rebuilt, checked and scored again after every change.")}</li>
                <li>• {t("Khoá những lượt phải giữ (phím L), rồi “Tối ưu phần còn lại” để CP-SAT xếp lại các lượt khác.", "Lock the runs that must stay (L key), then “Optimise the rest” lets CP-SAT re-sequence everything else.")}</li>
                <li>• <kbd className="rounded border px-1 text-xs">Ctrl Z</kbd> {t("hoàn tác", "undo")} · <kbd className="rounded border px-1 text-xs">Ctrl Shift Z</kbd> {t("làm lại", "redo")}</li>
              </ul>
            </Panel>}
          <ChangesPanel log={plan.log} changes={result?.changes ?? []} onSelect={setSelected} />
        </div>
      </div>

      <Dialog open={saveOpen} onOpenChange={(open) => { if (!open && !save.isPending) setSaveOpen(false); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("Lưu thành phương án mới", "Save as a new option")}</DialogTitle>
            <DialogDescription>{t("Phương án gốc giữ nguyên. Bản sửa được xếp hạng cùng các phương án khác, có thể so sánh và chốt như bình thường.", "The original option is kept. The edit is ranked with the other options and can be compared and committed as usual.")}</DialogDescription>
          </DialogHeader>
          <Field label={t("Tên ngắn", "Short name")} hint={t("vd. “Chuyển CNC_1 sang ca chiều”", "e.g. “CNC_1 work to the late shift”")}>
            <Input autoFocus maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} />
          </Field>
          <Field label={t("Lý do sửa (tuỳ chọn)", "Why (optional)")}>
            <Textarea rows={3} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} placeholder={t("vd. CNC_1 bảo trì đột xuất sáng thứ 3.", "e.g. CNC_1 has unplanned maintenance on Tuesday morning.")} />
          </Field>
          {save.isError && <p className="text-sm text-destructive" role="alert">{editErrorText(save.error, t)}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={save.isPending} onClick={() => setSaveOpen(false)}>{t("Hủy", "Cancel")}</Button>
            <Button disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? <Loader2 className="animate-spin" /> : <Save />}{t("Lưu phương án", "Save option")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <OptimizeDialog open={optimizeOpen} onClose={() => setOptimizeOpen(false)} base={base} request={request} plan={plan}
        operations={operations} origin={ctx.origin} clock={clock} canSaveEdit={canSave}
        onQueued={async (runId) => { setOptimizeOpen(false); await queryClient.invalidateQueries({ queryKey: ["dataset-runs"] }); onQueued(runId); }} />
      <ConfirmDialog open={leaveOpen} title={t("Bỏ các thay đổi?", "Discard the changes?")}
        description={t("Các thay đổi chưa lưu sẽ mất. Phương án gốc không bị ảnh hưởng.", "Unsaved changes are lost. The original option is not affected.")}
        confirmLabel={t("Bỏ thay đổi", "Discard")} onCancel={() => setLeaveOpen(false)} onConfirm={() => { setLeaveOpen(false); onCancel(); }} />
    </div>
  );
}

/* ---------- pieces ---------- */

function EditorBar({ title, summary, dirty, canUndo, canRedo, canSave, canOptimize, compact, onCompact, onUndo, onRedo, onReset, onCancel, onSave, onOptimize }: {
  title: ReactNode; summary: ReactNode; dirty: boolean; canUndo: boolean; canRedo: boolean; canSave: boolean; canOptimize: boolean; compact: boolean; onCompact: (value: boolean) => void;
  onUndo: () => void; onRedo: () => void; onReset: () => void; onCancel: () => void; onSave: () => void; onOptimize: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="sticky top-[6.5rem] z-20 flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-popover/95 px-3 py-2 shadow-float backdrop-blur" role="toolbar" aria-label={t("Sửa lịch", "Schedule editing")}>
      <span className="mr-auto min-w-0 truncate text-sm">{title}</span>
      {summary && <span className="order-last basis-full border-t pt-1.5">{summary}</span>}
      <div className="flex items-center gap-1">
        <Button size="icon" variant="ghost" className="size-8" disabled={!canUndo} onClick={onUndo} aria-label={t("Hoàn tác", "Undo")} title={t("Hoàn tác (Ctrl Z)", "Undo (Ctrl Z)")}><Undo2 /></Button>
        <Button size="icon" variant="ghost" className="size-8" disabled={!canRedo} onClick={onRedo} aria-label={t("Làm lại", "Redo")} title={t("Làm lại (Ctrl Shift Z)", "Redo (Ctrl Shift Z)")}><Redo2 /></Button>
        <Button size="icon" variant="ghost" className="size-8" disabled={!dirty} onClick={onReset} aria-label={t("Đặt lại như bản gốc", "Reset to the original")} title={t("Đặt lại như bản gốc", "Reset to the original")}><RotateCcw /></Button>
      </div>
      <ToggleGroup type="single" variant="outline" size="sm" value={compact ? "compact" : "keep"} onValueChange={(value) => value && onCompact(value === "compact")} aria-label={t("Cách xếp lại giờ", "How times are rebuilt")}>
        <ToggleGroupItem value="keep" className="px-2.5 text-xs" title={t("Lượt không sửa giữ giờ cũ; chỉ lượt bị đẩy mới dời", "Untouched runs keep their time; only pushed runs move")}>{t("Giữ giờ các lượt khác", "Keep other times")}</ToggleGroupItem>
        <ToggleGroupItem value="compact" className="px-2.5 text-xs" title={t("Mọi lượt dồn về sớm nhất theo thứ tự hiện tại", "Every run starts as early as the current order allows")}>{t("Dồn sớm nhất", "Pack early")}</ToggleGroupItem>
      </ToggleGroup>
      <Button size="sm" variant="outline" onClick={onCancel}><X />{t("Thoát", "Exit")}</Button>
      <Button size="sm" variant="outline" disabled={!canOptimize} onClick={onOptimize} title={t("Giữ các lượt đã khoá, để CP-SAT xếp lại phần còn lại", "Keep the locked runs, let CP-SAT re-sequence the rest")}><Sparkles />{t("Tối ưu phần còn lại…", "Optimise the rest…")}</Button>
      <Button size="sm" disabled={!canSave} onClick={onSave}><Save />{t("Lưu thành phương án mới", "Save as new option")}</Button>
    </div>
  );
}

/** The edit's effect in one line, kept in the sticky toolbar so it stays in view while dragging bars below. */
function EditSummary({ checking, valid, delta }: { checking: boolean; valid: boolean | null; delta: { late: number; cost: number; shortfall: number } | null }) {
  const { t } = useI18n();
  if (checking && !delta) return <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />{t("Đang kiểm tra…", "Checking…")}</span>;
  const part = (label: string, value: number, show: (v: number) => string) => value === 0 ? null
    : <span key={label} className={value < 0 ? "text-success" : "text-warning"}>{label} {value > 0 ? "+" : "−"}{show(Math.abs(value))}</span>;
  const parts = delta ? [part(t("Trễ", "Late"), delta.late, hours), part(t("Thiếu tồn", "Shortfall"), delta.shortfall, fmtN), part(t("Chi phí", "Cost"), delta.cost, fmtCost)].filter(Boolean) : [];
  return (
    <span className={cn("flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs font-medium tabular-nums", checking && "opacity-60")} aria-live="polite">
      {valid === false ? <span className="flex items-center gap-1 text-destructive"><AlertTriangle className="size-3.5" />{t("Chưa hợp lệ", "Not valid")}</span>
        : valid ? <span className="flex items-center gap-1 text-success"><CheckCircle2 className="size-3.5" />{t("Hợp lệ", "Valid")}</span> : null}
      {parts.length ? parts : valid ? <span className="text-muted-foreground">{t("KPI như bản gốc", "Same KPIs as the original")}</span> : null}
    </span>
  );
}

/** Why a dropped run did not land where it was dropped (the planner picks machine and order, the system the time).
    A warning only when the run is back where it was; otherwise the move worked and this is just its real start. */
function SlipNote({ op, wanted, before, pause, from, unmoved, origin }: {
  op: ScheduleOperation; wanted: number; before: ScheduleOperation | undefined; pause: readonly [number, number] | undefined; from: string; unmoved: boolean; origin: string;
}) {
  const { t } = useI18n();
  const at = formatClock(origin, op.block_start);
  const drop = formatClock(origin, wanted);
  const Icon = unmoved ? AlertTriangle : Info;
  return (
    <p className={cn("flex items-start gap-1.5 text-xs", unmoved ? "text-warning" : "text-muted-foreground")} role="status">
      <Icon className="mt-px size-3.5 shrink-0" />
      <span>
        {unmoved ? t(`${op.lot} vẫn ở chỗ cũ: không thể bắt đầu lúc ${drop}, sớm nhất là ${at}.`, `${op.lot} stays where it was: it cannot start at ${drop}, the earliest is ${at}.`)
          : op.machine !== from ? t(`Đã chuyển ${op.lot} sang ${op.machine}, bắt đầu lúc ${at} thay vì ${drop}.`, `${op.lot} moved to ${op.machine}, starting at ${at} instead of ${drop}.`)
            : t(`Đã dời ${op.lot}, bắt đầu lúc ${at} thay vì ${drop}.`, `${op.lot} moved, starting at ${at} instead of ${drop}.`)}{" "}
        {pause ? t(`${formatHour(origin, pause[0])}–${formatHour(origin, pause[1])} là giờ nghỉ ca, lượt chạy không vắt qua được.`, `${formatHour(origin, pause[0])}–${formatHour(origin, pause[1])} is a shift break, and a run cannot span it.`)
          : before ? t(`${op.machine} đang bận chạy ${before.lot} tới lúc đó.`, `${op.machine} is busy with ${before.lot} until then.`)
            : t("Lượt này phải chờ bán thành phẩm, khuôn, chỗ trong kho hoặc một ca đủ dài.", "It has to wait for semi-finished stock, a mold, warehouse space or a shift it fits in.")}
      </span>
    </p>
  );
}

/** What the edit does to the figures the ranking uses, against the original (live, like a what-if panel). */
function Impact({ ctx, base, metrics, checking }: { ctx: WorkspaceCtx; base: Alternative; metrics: Record<string, number> | null; checking: boolean }) {
  const { t } = useI18n();
  const m0 = base.metrics;
  const n = ctx.nOrders;
  const items: Array<{ label: string; before: number; after: number | null; show: (v: number) => string; higherIsBetter?: boolean }> = [
    { label: t("Đúng hạn", "On time"), before: n - (m0.late_orders ?? 0), after: metrics ? n - (metrics.late_orders ?? 0) : null, show: (v) => `${v}/${n}`, higherIsBetter: true },
    { label: t("Tổng trễ", "Total lateness"), before: m0.total_tardiness ?? 0, after: metrics?.total_tardiness ?? null, show: hours },
    { label: t("Thiếu tồn an toàn", "Safety shortfall"), before: m0.safety_shortfall ?? 0, after: metrics?.safety_shortfall ?? null, show: (v) => `${fmtN(v)} ${t("sp", "units")}` },
    { label: t("Chi phí vận hành", "Operating cost"), before: opsCostOf(m0, ctx.weights), after: metrics ? opsCostOf(metrics, ctx.weights) : null, show: fmtCost },
    { label: t("Ca máy mở", "Machine shifts open"), before: m0.activated_shifts ?? base.shifts.size, after: metrics?.activated_shifts ?? null, show: fmtN },
  ];
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5" aria-live="polite">
      {items.map((item) => {
        const value = item.after ?? item.before;
        const diff = item.after == null ? 0 : item.after - item.before;
        const good = item.higherIsBetter ? diff > 0 : diff < 0;
        return (
          <div key={item.label} className={cn("rounded-lg border bg-card px-3 py-2 shadow-card", checking && "opacity-70")}>
            <div className="text-xs text-muted-foreground">{item.label}</div>
            <div className="text-lg font-semibold tabular-nums">{item.show(value)}</div>
            <div className={cn("text-xs tabular-nums", diff === 0 ? "text-muted-foreground" : good ? "text-success" : "text-warning")}>
              {diff === 0 ? t("như bản gốc", "as original") : `${diff > 0 ? "+" : "−"}${item.show(Math.abs(diff)).replace(/\/\d+$/, "")} ${t("so với gốc", "vs original")}`}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Server refusals in the planner's words (the API message is for developers). */
function editErrorText(error: unknown, t: (vi: string, en: string) => string): string {
  const code = error instanceof ApiError ? error.code : "";
  const known: Record<string, [string, string]> = {
    PERIOD_CLOSED: ["Kỳ đã đóng: không lưu thêm phương án cho kỳ này.", "The period is closed: no more options can be stored for it."],
    NOT_BEFORE_OUTSIDE_HORIZON: ["Giờ “không bắt đầu trước” nằm ngoài kỳ. Chọn giờ trước khi kỳ kết thúc.", "An earliest start lies outside the period. Pick a time before the period ends."],
    EDIT_NOT_SUPPORTED: ["Chỉ sửa tay được lịch của mô hình 5 công đoạn.", "Only 5-stage schedules can be edited by hand."],
    RUN_NOT_EDITABLE: ["Phương án này chưa chạy xong nên chưa sửa được.", "This option has not finished, so it cannot be edited yet."],
    NOTHING_TO_OPTIMIZE: ["Mọi lượt đều đang được giữ: bỏ bớt khoá hoặc thu hẹp vùng giữ nguyên.", "Every run is kept: unlock some runs or shrink the frozen zone."],
    TIME_BUDGET_EXCEEDED: ["Thời gian tối ưu vượt giới hạn của hệ thống.", "The optimisation time exceeds the system limit."],
    EDIT_EMPTY: ["Bản sửa chưa thay đổi gì so với phương án gốc.", "The edit does not change anything yet."],
    EDIT_INVALID: ["Bản sửa chưa hợp lệ.", "The edit is not valid."],
    RUN_NOT_FOUND: ["Không tìm thấy phương án gốc (có thể đã bị xoá).", "The original option was not found (it may have been deleted)."],
  };
  if (known[code]) return t(...known[code]);
  if (error instanceof ApiError && error.status === 403) return t("Tài khoản chỉ có quyền xem, không sửa lịch được.", "This account is read-only and cannot edit schedules.");
  return apiErrorMessage(error, t("Không kết nối được máy chủ. Thử lại sau.", "Could not reach the server. Try again."));
}

function issueText(issue: ScheduleEditIssue, origin: string, t: (vi: string, en: string) => string): string {
  const at = issue.minute != null ? formatClock(origin, issue.minute) : "";
  const subject = issue.subject ?? "";
  switch (issue.code) {
    case "STOCK_CAP": return t(`Kho thành phẩm ${productLabel(subject)} vượt sức chứa lúc ${at}.`, `Finished stock of ${productLabel(subject)} exceeds the warehouse cap at ${at}.`);
    case "BTP_SHORT": return t(`Thiếu bán thành phẩm ${subject} lúc ${at}: lượt dùng nó chạy trước khi kịp làm ra.`, `Semi-finished ${subject} runs out at ${at}: a run uses it before it is made.`);
    case "BTP_CAPACITY": return t(`Kho bán thành phẩm ${subject} vượt sức chứa lúc ${at}.`, `Semi-finished buffer ${subject} exceeds its capacity at ${at}.`);
    case "FINISHED_SHORT": return t(`Không đủ ${productLabel(subject)} để giao lúc ${at}.`, `Not enough ${productLabel(subject)} to ship at ${at}.`);
    case "HORIZON": return t(`Lượt ${subject} bị đẩy ra ngoài cuối kỳ.`, `Run ${subject} is pushed past the end of the period.`);
    case "NO_FEASIBLE_SLOT": return t(`Không xếp được ${issue.runs.join(", ")}: chúng chờ bán thành phẩm chưa được làm trước, hoặc kỳ đã kín. Thử cho lượt công đoạn trước làm sớm hơn.`, `Cannot place ${issue.runs.join(", ")}: they wait for semi-finished stock not made before them, or the period is full. Try moving the upstream run earlier.`);
    default: return issue.raw;
  }
}

function Status({ dirty, loading, error, issues, valid, origin, onSelect }: {
  dirty: boolean; loading: boolean; error: unknown; issues: ScheduleEditIssue[]; valid: boolean; origin: string; onSelect: (lot: string) => void;
}) {
  const { t } = useI18n();
  if (!dirty) return <p className="text-sm text-muted-foreground">{t("Chưa có thay đổi. Kéo một thanh trên Gantt hoặc bấm vào nó để bắt đầu sửa.", "No changes yet. Drag a bar on the Gantt chart or click it to start editing.")}</p>;
  if (loading) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t("Đang xếp lại và kiểm tra…", "Rebuilding and checking…")}</p>;
  if (error) return <p className="text-sm text-destructive" role="alert">{editErrorText(error, t)}</p>;
  if (valid) return <p className="flex items-center gap-2 rounded-lg border border-success/30 bg-success-soft px-3 py-2 text-sm text-success" role="status"><CheckCircle2 className="size-4" />{t("Lịch hợp lệ — đã qua bộ kiểm độc lập.", "Valid schedule — passed the independent validator.")}</p>;
  return (
    <div className="rounded-lg border border-destructive/30 bg-danger-soft px-3 py-2 text-sm text-destructive" role="alert">
      <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="size-4" />{t("Bản sửa này chưa hợp lệ nên chưa lưu được:", "This edit is not valid yet, so it cannot be saved:")}</p>
      <ul className="mt-1 grid gap-0.5 pl-6">
        {issues.slice(0, 5).map((issue, index) => <li key={`${issue.code}-${index}`}>{issueText(issue, origin, t)}{issue.runs.length > 0 && <> <button type="button" className="font-semibold underline" onClick={() => onSelect(issue.runs[0])}>{t("Xem", "Show")}</button></>}</li>)}
        {issues.length > 5 && <li>{t(`… và ${issues.length - 5} lỗi khác.`, `… and ${issues.length - 5} more.`)}</li>}
      </ul>
      <p className="mt-1 text-xs">{t("Hoàn tác (Ctrl Z) hoặc chỉnh tiếp cho tới khi hợp lệ.", "Undo (Ctrl Z) or keep editing until it is valid.")}</p>
    </div>
  );
}

function RunPanel({ op, original, origin, horizon, plan, eligible, clock, onClose, onMachine, onStep, onNotBefore, locked, onLock }: {
  op: ScheduleOperation; original: ScheduleOperation | undefined; origin: string; horizon: number; plan: Plan; eligible: string[];
  clock: { toInput: (minute: number) => string; fromInput: (value: string) => number };
  onClose: () => void; onMachine: (machine: string) => void; onStep: (delta: -1 | 1) => void; onNotBefore: (minute: number | null) => void;
  locked: boolean; onLock: () => void;
}) {
  const { t } = useI18n();
  const machine = Object.keys(plan.sequence).find((m) => plan.sequence[m].includes(op.lot)) ?? op.machine;
  const list = plan.sequence[machine] ?? [];
  const index = list.indexOf(op.lot);
  const floor = plan.notBefore[op.lot];
  const [draft, setDraft] = useState<string | null>(null);
  const inside = (value: string) => { const minute = clock.fromInput(value); return Number.isFinite(minute) && minute >= 0 && minute < horizon; };
  const value = draft ?? clock.toInput(floor ?? op.block_start);
  const moved = original && (original.machine !== op.machine || original.block_start !== op.block_start);
  return (
    <Panel title={<span className="flex items-center justify-between gap-2"><span>{runLabel(op.lot, op.item)} <span className="font-normal text-muted-foreground">({op.lot})</span></span><Button size="icon" variant="ghost" className="size-7" onClick={onClose} aria-label={t("Bỏ chọn", "Deselect")}><X /></Button></span>}
      description={`${stageLabel(op.stage)}${op.item ? ` · ${itemLabel(op.item)}` : ""} · ${formatClock(origin, op.block_start)} → ${formatClock(origin, op.end)} (${formatDuration(op.end - op.block_start)})`}>
      <div className="grid gap-4">
        <Button size="sm" variant={locked ? "default" : "outline"} aria-pressed={locked} onClick={onLock} className="justify-start">
          {locked ? <Lock /> : <LockOpen />}{locked ? t("Đã khoá — giữ nguyên khi tối ưu", "Locked — kept when optimising") : t("Khoá lượt này (L)", "Lock this run (L)")}
        </Button>
        {moved && original && <p className="rounded-md bg-surface-2 px-3 py-2 text-xs text-muted-foreground">{t("Bản gốc", "Original")}: {original.machine} · {formatClock(origin, original.block_start)}</p>}
        <Field label={t("Máy", "Machine")} hint={eligible.length <= 1 ? t("Chỉ có máy này làm được lượt này.", "Only this machine can make this run.") : undefined}>
          <Select value={machine} onValueChange={onMachine} disabled={eligible.length <= 1}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>{eligible.map((id) => <SelectItem key={id} value={id}>{id}</SelectItem>)}</SelectContent>
          </Select>
        </Field>
        {/* Groups of buttons are not <label>s (a label would forward clicks to its first button). */}
        <Group label={t("Thứ tự trên máy", "Order on the machine")} hint={t(`Lượt thứ ${index + 1} / ${list.length} trên ${machine}`, `Run ${index + 1} of ${list.length} on ${machine}`)}>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={index <= 0} onClick={() => onStep(-1)}><ArrowLeft />{t("Làm trước", "Earlier")}</Button>
            <Button size="sm" variant="outline" disabled={index < 0 || index >= list.length - 1} onClick={() => onStep(1)}>{t("Làm sau", "Later")}<ArrowRight /></Button>
          </div>
        </Group>
        <Group label={t("Không bắt đầu trước", "Not before")} hint={floor != null ? t("Lượt sẽ bắt đầu ở ô hợp lệ sớm nhất từ giờ này.", "The run starts at the earliest valid slot from this time.") : t("Chưa đặt: lượt bắt đầu sớm nhất có thể.", "Not set: the run starts as early as possible.")}>
          <div className="flex flex-wrap gap-2">
            <Input type="datetime-local" step={900} className="w-auto" aria-label={t("Không bắt đầu trước", "Not before")} min={clock.toInput(0)} max={clock.toInput(horizon - 15)} value={value} onChange={(event) => setDraft(event.target.value)} />
            <Button size="sm" disabled={!draft || !inside(draft)} onClick={() => { if (draft) onNotBefore(clock.fromInput(draft)); setDraft(null); }}>{t("Áp dụng", "Apply")}</Button>
            {draft && !inside(draft) && <span className="basis-full text-xs text-destructive">{t("Giờ này nằm ngoài kỳ.", "This time is outside the period.")}</span>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" onClick={() => onNotBefore(op.block_start)}><Clock />{t("Không sớm hơn giờ hiện tại", "Not earlier than now")}</Button>
            {floor != null && <Button size="sm" variant="ghost" onClick={() => { setDraft(null); onNotBefore(null); }}><X />{t("Bỏ giờ sớm nhất", "Clear")}</Button>}
          </div>
        </Group>
      </div>
    </Panel>
  );
}

function Group({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="grid gap-1.5">
      <span className="text-xs font-semibold text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

function ChangesPanel({ log, changes, onSelect }: { log: string[]; changes: Array<{ run: string; from_machine: string; to_machine: string; from_start: number; to_start: number }>; onSelect: (lot: string) => void }) {
  const { t } = useI18n();
  if (!log.length) return null;
  return (
    <Panel title={t(`Thay đổi · ${log.length} thao tác, ${changes.length} lượt bị ảnh hưởng`, `Changes · ${log.length} edits, ${changes.length} runs affected`)}>
      <ol className="grid gap-1 text-sm">{log.map((line, index) => <li key={`${index}-${line}`} className="text-muted-foreground"><span className="mr-1.5 tabular-nums">{index + 1}.</span>{line}</li>)}</ol>
      {changes.length > 0 && <>
        <h4 className="mt-3 mb-1 text-xs font-semibold text-muted-foreground">{t("Lượt bị ảnh hưởng", "Affected runs")}</h4>
        <ul className="grid max-h-64 gap-0.5 overflow-y-auto text-xs">
          {changes.map((change) => {
            const shift = change.to_start - change.from_start;
            return <li key={change.run}><button type="button" className="flex w-full justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-muted" onClick={() => onSelect(change.run)}>
              <span className="font-medium">{change.run}</span>
              <span className="text-muted-foreground">{change.from_machine !== change.to_machine ? `${change.from_machine} → ${change.to_machine}` : ""}{shift ? ` ${shift > 0 ? "+" : "−"}${formatDuration(Math.abs(shift))}` : ""}</span>
            </button></li>;
          })}
        </ul>
      </>}
      <Hint>{t("Viền nét đứt trên Gantt đánh dấu các lượt này.", "These runs have a dashed outline on the Gantt chart.")}</Hint>
    </Panel>
  );
}

const BUDGETS: Array<[number, [string, string]]> = [[30, ["30 giây", "30 s"]], [120, ["2 phút", "2 min"]], [300, ["5 phút", "5 min"]]];
const FREEZE: Array<[string, [string, string]]> = [["none", ["Không", "None"]], ["now", ["Tới bây giờ", "Until now"]], ["24", ["24 giờ đầu", "First 24 h"]], ["48", ["48 giờ đầu", "First 48 h"]], ["custom", ["Tới…", "Until…"]]];

/** "Optimise the rest": what stays, what CP-SAT may change, how long it may take. */
function OptimizeDialog({ open, onClose, base, request, plan, operations, origin, clock, canSaveEdit, onQueued }: {
  open: boolean; onClose: () => void; base: Alternative; request: ScheduleEditRequest; plan: Plan; operations: ScheduleOperation[]; origin: string;
  clock: { toInput: (minute: number) => string; fromInput: (value: string) => number }; canSaveEdit: boolean; onQueued: (runId: string) => void;
}) {
  const { t } = useI18n();
  const [keepEdited, setKeepEdited] = useState(true);
  // While the period is running, what already happened (before now) is kept unless the planner says otherwise.
  const now = Math.ceil(nowMinute(origin) / 15) * 15;
  const running = now > 0 && now < base.run.horizon_minutes;
  const [freeze, setFreeze] = useState(running ? "now" : "none");
  const [until, setUntil] = useState(() => clock.toInput(1440));
  const [budget, setBudget] = useState(120);
  const [label, setLabel] = useState("");
  const [saveEdit, setSaveEdit] = useState(false);
  const freezeUntil = freeze === "none" ? null : freeze === "now" ? now : freeze === "custom" ? Math.max(0, clock.fromInput(until)) : Number(freeze) * 60;
  const edited = new Set([...plan.moved, ...Object.keys(plan.notBefore)]);
  const kept = new Set([...plan.locked, ...(keepEdited ? edited : []), ...operations.filter((op) => freezeUntil != null && op.block_start < freezeUntil).map((op) => op.lot)]);
  const free = operations.length - kept.size;
  const run = useMutation({
    mutationFn: async () => {
      const name = label.trim() || null;
      // Optionally keep the hand edit itself as an option, to compare it with what the solver makes of it.
      const from = saveEdit && canSaveEdit ? (await saveScheduleEdit(base.id, { ...request, label: name })).id : null;
      const payload = { pinned: plan.locked, keep_edited: keepEdited, freeze_until: freezeUntil, time_budget_seconds: budget, label: name };
      return from
        ? optimizeScheduleEdit(from, { sequence: sequenceOf(operations), moved: [], not_before: {}, compact: false, ...payload, keep_edited: false, pinned: [...kept] })
        : optimizeScheduleEdit(base.id, { ...request, ...payload });
    },
    onSuccess: (queued) => onQueued(queued.id),
  });
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !run.isPending) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("Tối ưu phần còn lại", "Optimise the rest")}</DialogTitle>
          <DialogDescription>{t("CP-SAT xếp lại mọi lượt không được giữ, xuất phát từ lịch đang sửa. Kết quả là một phương án mới, không bao giờ tệ hơn lịch đang sửa.", "CP-SAT re-sequences every run that is not kept, starting from the schedule being edited. The result is a new option, never worse than the edited schedule.")}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid grid-cols-2 gap-2 text-sm">
            <div className="rounded-lg border bg-surface-2 px-3 py-2"><div className="text-xs text-muted-foreground">{t("Giữ nguyên", "Kept")}</div><b className="text-lg tabular-nums">{kept.size}</b> <span className="text-muted-foreground">{t("lượt", "runs")}</span></div>
            <div className="rounded-lg border bg-surface-2 px-3 py-2"><div className="text-xs text-muted-foreground">{t("CP-SAT được đổi", "CP-SAT may change")}</div><b className="text-lg tabular-nums">{free}</b> <span className="text-muted-foreground">{t("lượt", "runs")}</span></div>
          </div>
          <label className="flex items-start gap-2.5 text-sm">
            <Checkbox checked={keepEdited} onCheckedChange={(value) => setKeepEdited(value === true)} className="mt-0.5" />
            <span>{t(`Giữ nguyên các lượt tôi đã sửa (${edited.size})`, `Keep the runs I edited (${edited.size})`)}<span className="block text-xs text-muted-foreground">{t(`Cộng với ${plan.locked.length} lượt đã khoá.`, `Plus ${plan.locked.length} locked runs.`)}</span></span>
          </label>
          <Group label={t("Vùng giữ nguyên (lượt bắt đầu trước mốc này không đổi)", "Frozen zone (runs starting before this stay)")}>
            <ToggleGroup type="single" variant="outline" size="sm" value={freeze} onValueChange={(value) => value && setFreeze(value)} className="flex-wrap justify-start">
              {FREEZE.filter(([value]) => value !== "now" || running).map(([value, text]) => <ToggleGroupItem key={value} value={value} className="px-2.5 text-xs">{t(...text)}</ToggleGroupItem>)}
            </ToggleGroup>
            {freeze === "custom" && <Input type="datetime-local" step={900} className="w-auto" aria-label={t("Giữ nguyên tới", "Frozen until")} min={clock.toInput(0)} max={clock.toInput(base.run.horizon_minutes)} value={until} onChange={(event) => setUntil(event.target.value)} />}
            {freezeUntil != null && <span className="text-xs text-muted-foreground">{t(`Giữ nguyên trước ${formatClock(origin, freezeUntil)}`, `Frozen before ${formatClock(origin, freezeUntil)}`)}</span>}
          </Group>
          <Group label={t("Thời gian cho phép", "Time allowed")} hint={t("Lâu hơn thường tốt hơn; có thể tiếp tục làm việc trong lúc chờ.", "Longer usually finds more; you can keep working meanwhile.")}>
            <ToggleGroup type="single" variant="outline" size="sm" value={String(budget)} onValueChange={(value) => value && setBudget(Number(value))} className="justify-start">
              {BUDGETS.map(([seconds, text]) => <ToggleGroupItem key={seconds} value={String(seconds)} className="px-3 text-xs">{t(...text)}</ToggleGroupItem>)}
            </ToggleGroup>
          </Group>
          <Field label={t("Tên ngắn (tuỳ chọn)", "Short name (optional)")}><Input maxLength={80} value={label} placeholder={t("vd. Giữ CAST_2, tối ưu phần sau", "e.g. Keep CAST_2, optimise the rest")} onChange={(event) => setLabel(event.target.value)} /></Field>
          {canSaveEdit && (
            <label className="flex items-start gap-2.5 text-sm">
              <Checkbox checked={saveEdit} onCheckedChange={(value) => setSaveEdit(value === true)} className="mt-0.5" />
              <span>{t("Lưu cả bản sửa hiện tại thành phương án riêng", "Also save the current edit as its own option")}<span className="block text-xs text-muted-foreground">{t("Để so sánh bản tay với kết quả tối ưu.", "To compare the hand edit with the optimised result.")}</span></span>
            </label>
          )}
          <Hint className="mt-0">{t("Lưu ý: nếu còn công suất trống, CP-SAT có thể thêm lượt làm trước cho đơn dài hạn để giảm thiếu tồn an toàn.", "Note: with spare capacity, CP-SAT may add build-ahead runs for long-dated orders to reduce safety-stock shortfall.")}</Hint>
          {run.isError && <p className="text-sm text-destructive" role="alert">{editErrorText(run.error, t)}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={run.isPending} onClick={onClose}>{t("Hủy", "Cancel")}</Button>
          <Button disabled={run.isPending || free <= 0} onClick={() => run.mutate()}>{run.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />}{t(`Tối ưu ${free} lượt`, `Optimise ${free} runs`)}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
