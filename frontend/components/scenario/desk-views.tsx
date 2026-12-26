"use client";

import { ArrowRight, CalendarRange, CheckCircle2, GitCompare, Pencil, Plus } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";

import { EmptyState, Hint, Panel } from "@/components/blocks";
import { TradeoffChart } from "@/components/decision/charts";
import {
  AlternativeCards, DeliveriesTable, DiffCard, FormulaDetails, PartsTable, RankingTable, rankReason, SpeedSection, StatTiles, StockCard, WhyCards,
  type WorkspaceCtx,
} from "@/components/decision/sections";
import { useI18n } from "@/components/i18n-provider";
import { OrderTimeline } from "@/components/order-timeline";
import { ScheduleGantt } from "@/components/schedule-gantt";
import { differenceNote, LoadHeatmap, OptimiserNotice, PeriodMetrics, WhyOrderPanel } from "@/components/scenario/schedule-insights";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SkeletonCards } from "@/components/ui-states";
import { algorithmInfo } from "@/lib/algorithms";
import { fmtCost, fmtN, hours, isPlannerRun, lateMinutes, opsCost, POLICIES, policyOf, type Alternative, type Delivery, type PolicyKey } from "@/lib/decision";
import type { DecisionEntry } from "@/lib/decision-log";
import { gapText, optimalityGap } from "@/lib/explain";
import { formatDateTime, solverStatusLabel } from "@/lib/format";
import type { ScheduleRunDetail } from "@/lib/types";
import { cn } from "@/lib/utils";

const NONE = "__none__";

/* ---------- overview: where the scenario stands (Databricks object "Overview" header card) ---------- */

export function DeskSummary({ ctx, pending, decided, onOpen, onGenerate, canGenerate }: {
  ctx: WorkspaceCtx; pending: number; decided: DecisionEntry | null; onOpen: (view: "options" | "decide") => void; onGenerate: () => void; canGenerate: boolean;
}) {
  const { t } = useI18n();
  const best = ctx.byId.get(ctx.list.keys[0] ?? "");
  return (
    <Panel title={t("Điều độ", "Scheduling")} description={t("Phương án đã sinh trên revision này và quyết định gần nhất.", "Options generated on this revision and the latest decision.")}
      actions={<Button size="sm" variant="outline" onClick={onGenerate} disabled={!canGenerate}><Plus />{t("Sinh phương án", "Generate options")}</Button>}>
      <dl className="grid gap-px overflow-hidden rounded-md border bg-border sm:grid-cols-3">
        <SummaryCell label={t("Phương án", "Options")} action={ctx.alts.length > 0 && <LinkButton onClick={() => onOpen("options")}>{t("So sánh", "Compare")}</LinkButton>}>
          <b className="text-lg font-semibold tabular-nums">{ctx.alts.length}</b> <span className="text-muted-foreground">{t("lịch khả thi", "feasible")} · {ctx.list.keys.length} {t("đề xuất", "recommended")}</span>
          {pending > 0 && <span className="block text-xs text-primary">{t(`Đang giải ${pending}…`, `Solving ${pending}…`)}</span>}
        </SummaryCell>
        <SummaryCell label={t(`Đề xuất #1 · ${policyOf(ctx.policy).name}`, `Recommended #1 · ${policyOf(ctx.policy).name}`)}>
          {best ? <>
            <b className="font-semibold">{ctx.displayName(best.id)}</b>
            <span className="block text-xs text-muted-foreground">{t("đúng hạn", "on time")} {ctx.nOrders - best.late}/{ctx.nOrders} · {t("thiếu tồn", "shortfall")} {fmtN(best.metrics.safety_shortfall ?? 0)} · {best.shifts.size} {t("ca máy mở", "machine shifts open")}</span>
          </> : <span className="text-muted-foreground">{t("Chưa có phương án", "No options yet")}</span>}
        </SummaryCell>
        <SummaryCell label={t("Quyết định", "Decision")} action={ctx.alts.length > 0 && <LinkButton onClick={() => onOpen("decide")}>{decided ? t("Nhật ký", "Log") : t("Chốt", "Commit")}</LinkButton>}>
          {decided ? <>
            <span className="flex items-center gap-1.5 font-semibold"><CheckCircle2 className="size-3.5 text-success" />{decided.alternative}</span>
            <span className="block truncate text-xs text-muted-foreground">{formatDateTime(decided.at)} · “{decided.reason}”</span>
          </> : <span className="text-muted-foreground">{t("Chưa chốt", "Not committed")}</span>}
        </SummaryCell>
      </dl>
    </Panel>
  );
}

function SummaryCell({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0 bg-card px-3.5 py-3">
      <dt className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">{label}{action}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" onClick={onClick} className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline">{children}<ArrowRight className="size-3" /></button>;
}

/* ---------- options: policy, recommended cards, trade-off chart ---------- */

export function OptionsView({ ctx, policy, onPolicy, current, decided, loading, onPick, onGenerate, onThorough, canGenerate }: {
  ctx: WorkspaceCtx; policy: PolicyKey; onPolicy: (policy: PolicyKey) => void; current: string | null; decided: string | null; loading: boolean;
  onPick: (id: string) => void; onGenerate: () => void; onThorough?: () => void; canGenerate: boolean;
}) {
  const { t } = useI18n();
  if (loading && !ctx.alts.length) return <SkeletonCards count={3} />;
  if (!ctx.alts.length) {
    return <EmptyState icon={<Plus />} title={t("Chưa có phương án lịch nào", "No schedule options yet")}
      description={t("Hệ thống chạy vài thuật toán trên cùng dữ liệu rồi đề xuất các lịch đáng cân nhắc để bạn so sánh và chốt. Mức “Nhanh” cho kết quả trong khoảng 1 phút.", "The system runs a few algorithms on the same data and recommends the schedules worth considering, for you to compare and commit. “Quick” returns results in about a minute.")}
      action={<Button onClick={onGenerate} disabled={!canGenerate}>{t("Sinh phương án đầu tiên", "Generate the first options")}</Button>} />;
  }
  const manual = ctx.alts.filter((alt) => isPlannerRun(alt.algorithm) && !ctx.list.keys.includes(alt.id)).map((alt) => alt.id);
  const note = differenceNote(ctx);
  return (
    <div className="grid min-w-0 gap-4">
      <OptimiserNotice ctx={ctx} onThorough={canGenerate ? onThorough : undefined} />
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold">{t("Kỳ này ưu tiên gì?", "What matters most this period?")}</h3>
          <ToggleGroup type="single" variant="outline" size="sm" value={policy} onValueChange={(value) => value && onPolicy(value as PolicyKey)} aria-label={t("Chính sách xếp hạng", "Ranking policy")}>
            {POLICIES.map((item) => <ToggleGroupItem key={item.key} value={item.key} className="px-3 data-[state=on]:bg-primary data-[state=on]:text-primary-foreground">{item.name}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>
        <Hint>{policyOf(policy).note}</Hint>
        <FormulaDetails ctx={ctx} />
      </Panel>
      {note && <p className="rounded-lg border border-dashed bg-surface-2 px-3.5 py-2.5 text-sm"><b>{t("Khác biệt chính:", "What really differs:")}</b> {note}</p>}
      <AlternativeCards ctx={ctx} current={current} decided={decided} onPick={onPick} />
      {/* A planner's own edits stay in view even when another option beats them. */}
      {manual.length > 0 && <>
        <h3 className="mt-1 text-sm font-semibold">{t(`Bản của bạn ngoài đề xuất · ${manual.length}`, `Your versions not recommended · ${manual.length}`)}</h3>
        <AlternativeCards ctx={ctx} current={current} decided={decided} onPick={onPick} ids={manual} label={t("Bản sửa tay và tối ưu của bạn", "Your edits and re-optimisations")} />
      </>}
      <Hint className="mt-0">{t(`Đề xuất ${ctx.list.keys.length} trong ${ctx.alts.length} lịch: các lịch còn lại đều thua ít nhất một lịch đề xuất ở cả ba mặt (trễ hạn, thiếu tồn an toàn, chi phí vận hành). Bấm một thẻ để xem nhanh.`, `Recommending ${ctx.list.keys.length} of ${ctx.alts.length} schedules: every other schedule is beaten by a recommended one on all three axes (lateness, safety-stock shortfall, operating cost). Click a card for a quick look.`)}</Hint>
      {ctx.alts.length > 1 && <Panel title={t("Đánh đổi: chi phí vận hành ↔ thiếu tồn an toàn", "Trade-off: operating cost ↔ safety-stock shortfall")}>
        <TradeoffChart alternatives={ctx.alts} weights={ctx.weights} list={ctx.list} current={current} displayName={ctx.displayName} onPick={onPick} />
        <Hint>{t("Càng gần góc dưới bên trái càng tốt. Chấm xanh có tên là phương án đề xuất, chấm xám là các lịch khác (xem tab Phân tích); đường nét đứt nối các phương án đề xuất.", "Closer to the bottom-left corner is better. Named green dots are recommended options, grey dots are other schedules (see the Analysis tab); the dashed line joins the recommended options.")}</Hint>
      </Panel>}
    </div>
  );
}

/* ---------- schedule: one option in depth, optionally against another ---------- */

export function ScheduleView({ ctx, current, compare, deliveries, onPick, onCompare, onEdit, frozenUntil }: {
  ctx: WorkspaceCtx; current: Alternative | null; compare: Alternative | null; deliveries: Delivery[]; onPick: (id: string) => void; onCompare: (id: string | null) => void;
  /** Present when the schedule can be edited by hand (5-stage model). */
  onEdit?: (id: string) => void;
  /** Runs before this minute are fixed (a reschedule): shaded on the Gantt chart. */
  frozenUntil?: number | null;
}) {
  const { t } = useI18n();
  const [order, setOrder] = useState<string | null>(null);
  const [mode, setMode] = useState<"machines" | "orders" | "load">("machines");
  if (!current) return <EmptyState icon={<CalendarRange />} title={t("Chưa có lịch để xem", "No schedule to view")} description={t("Sinh phương án ở tab Phương án trước.", "Generate options in the Options tab first.")} />;
  const others = ctx.alts.filter((alt) => !ctx.list.name[alt.id]);
  const optionItems = (disabledId: string | null, suffix: string) => <>
    <SelectGroup><SelectLabel>{t("Phương án đề xuất", "Recommended options")}</SelectLabel>{ctx.list.keys.map((id) => <SelectItem key={id} value={id} disabled={id === disabledId}>{ctx.displayName(id)}{id === disabledId ? suffix : ""}</SelectItem>)}</SelectGroup>
    {others.length > 0 && <SelectGroup><SelectLabel>{t("Lịch khác", "Other schedules")}</SelectLabel>{others.map((alt) => <SelectItem key={alt.id} value={alt.id} disabled={alt.id === disabledId}>{alt.label}</SelectItem>)}</SelectGroup>}
  </>;
  const late = deliveries.filter((d) => d.tardiness > 0).length;
  const fallback = current.run.solver_status === "HEURISTIC_FALLBACK";
  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1">
          <span className="text-xs font-semibold text-muted-foreground">{t("Phương án", "Option")}</span>
          <Select value={current.id} onValueChange={(id) => { setOrder(null); onPick(id); }}><SelectTrigger size="sm" className="w-full sm:w-64"><SelectValue /></SelectTrigger><SelectContent>{optionItems(null, "")}</SelectContent></Select>
        </label>
        <label className="grid gap-1">
          <span className="text-xs font-semibold text-muted-foreground">{t("So với", "Compare with")}</span>
          <Select value={compare?.id ?? NONE} onValueChange={(value) => onCompare(value === NONE ? null : value)}>
            <SelectTrigger size="sm" className="w-full sm:w-64"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value={NONE}>— {t("không so sánh", "no comparison")} —</SelectItem><SelectSeparator />{optionItems(current.id, t(" (đang xem)", " (viewing)"))}</SelectContent>
          </Select>
        </label>
        <p className={cn("text-xs text-muted-foreground sm:ml-auto", fallback && "text-warning")} title={`seed ${current.run.seed} · ${current.run.time_budget_seconds}s`}>
          {t("Dựng bằng", "Built by")} {algorithmInfo(current.algorithm).label}{isPlannerRun(current.algorithm) ? t(` từ ${editedFrom(ctx, current)}`, ` from ${editedFrom(ctx, current)}`) : ` · ${solverStatusLabel(current.run.solver_status)}`} · {formatDateTime(current.run.created_at)}
        </p>
        {onEdit && <Button size="sm" variant="outline" onClick={() => onEdit(current.id)}><Pencil />{t("Sửa lịch này bằng tay", "Edit this schedule by hand")}</Button>}
      </div>
      <StatTiles ctx={ctx} alt={current} />
      <Panel flush>
        <div className="flex flex-wrap items-center gap-3 border-b px-4 py-2.5">
          <ToggleGroup type="single" variant="outline" size="sm" value={mode} onValueChange={(value) => value && setMode(value as typeof mode)} aria-label={t("Cách xem lịch", "How to view the schedule")}>
            <ToggleGroupItem value="machines" className="px-3 text-xs">{t("Theo máy", "By machine")}</ToggleGroupItem>
            <ToggleGroupItem value="orders" className="px-3 text-xs" disabled={!ctx.input}>{t("Theo đơn hàng", "By order")}{late > 0 && <span className="ml-1 rounded-full bg-destructive px-1.5 text-[10px] text-white">{late}</span>}</ToggleGroupItem>
            <ToggleGroupItem value="load" className="px-3 text-xs" disabled={!ctx.input}>{t("Tải máy", "Machine load")}</ToggleGroupItem>
          </ToggleGroup>
          {order && <span className="text-xs text-muted-foreground">{t("Đang xem đơn", "Showing order")} <b className="text-foreground">{order}</b> · <button type="button" className="font-semibold text-primary hover:underline" onClick={() => setOrder(null)}>{t("bỏ chọn", "clear")}</button></span>}
        </div>
        {mode === "machines" && <ScheduleGantt operations={current.run.operations} input={ctx.input} origin={ctx.origin} horizon={current.run.horizon_minutes} deliveries={deliveries}
          compare={compare ? { operations: compare.run.operations, label: ctx.displayName(compare.id) } : null} frozenUntil={frozenUntil} focusOrder={order} onOrder={setOrder} />}
        {mode === "orders" && ctx.input && <OrderTimeline input={ctx.input} operations={current.run.operations} origin={ctx.origin} horizon={current.run.horizon_minutes} deliveries={deliveries} focusOrder={order} onOrder={setOrder} />}
        {mode === "load" && <div className="p-4"><LoadHeatmap ctx={ctx} alt={current} embedded /></div>}
      </Panel>
      {order && <div id="schedule-focus" className="scroll-mt-28"><WhyOrderPanel key={`${current.id}-${order}`} ctx={ctx} alt={current} order={order} onClose={() => setOrder(null)} onEdit={onEdit ? () => onEdit(current.id) : undefined} /></div>}
      {compare && <DiffCard ctx={ctx} a={current} b={compare} />}
      <div className="grid min-w-0 gap-4 2xl:grid-cols-12">
        <div className="min-w-0 2xl:col-span-7"><DeliveriesTable ctx={ctx} deliveries={deliveries} focus={order} onOrder={(id) => { setOrder(id); if (id) window.requestAnimationFrame(() => document.getElementById("schedule-focus")?.scrollIntoView({ behavior: "smooth", block: "center" })); }} /></div>
        <div className="min-w-0 2xl:col-span-5"><StockCard ctx={ctx} alt={current} /></div>
      </div>
      <details className="group rounded-lg border bg-card px-4 py-3 shadow-card">
        <summary className="cursor-pointer text-sm font-semibold">{t("Thuật toán đã dựng lịch này thế nào", "How the algorithm built this schedule")}</summary>
        <div className="mt-3"><WhyCards ctx={ctx} alt={current} /></div>
      </details>
    </div>
  );
}

/** Name of the option a manual edit started from (or its short id when that run is not loaded). */
function editedFrom(ctx: WorkspaceCtx, alt: Alternative): string {
  const source = alt.run.solver_metadata?.edited_from;
  return typeof source === "string" ? (ctx.byId.has(source) ? ctx.displayName(source) : source.slice(0, 8)) : "—";
}

/* ---------- analysis: every schedule, algorithm speed ---------- */

export function AnalysisView({ ctx, runs, current, onPick, truncatedAt, matrix, decisions }: { ctx: WorkspaceCtx; runs: ScheduleRunDetail[]; current: string | null; onPick: (id: string) => void; truncatedAt: number | null; matrix: ReactNode; decisions: DecisionEntry[] }) {
  const { t } = useI18n();
  if (!ctx.alts.length) return matrix ? <div className="grid min-w-0 gap-4">{matrix}</div> : <EmptyState icon={<CalendarRange />} title={t("Chưa có gì để phân tích", "Nothing to analyse yet")} description={t("Phân tích xuất hiện sau khi có ít nhất một lần chạy.", "Analysis appears once there is at least one run.")} />;
  return (
    <div className="grid min-w-0 gap-4">
      <PeriodMetrics ctx={ctx} entries={decisions} />
      {matrix}
      <Panel title={t("Xếp hạng mọi lịch theo chính sách đang chọn", "Every schedule ranked under the selected policy")}>
        <RankingTable ctx={ctx} current={current} onPick={onPick} />
        <Hint>{t("Bấm một dòng để xem nhanh lịch đó.", "Click a row for a quick look at that schedule.")} {truncatedAt ? t(`Hiển thị ${truncatedAt} lần chạy gần nhất.`, `Showing the ${truncatedAt} most recent runs.`) : ""}</Hint>
      </Panel>
      <Panel title={t("Điểm tách theo thành phần", "Score by component")}>
        <PartsTable ctx={ctx} />
        <Hint>{t("Mỗi ô là điểm đóng góp = trọng số × giá trị (giá trị ghi nhỏ bên dưới). Cộng các ô của từng tầng ra đúng điểm tầng đó.", "Each cell is the contribution = weight × value (value shown small below). The cells of a tier add up to that tier's score.")}</Hint>
      </Panel>
      {runs.length > 0 && <>
        <h3 className="mt-2 text-sm font-semibold">{t(`Tốc độ thuật toán · ${new Set(runs.map((run) => run.algorithm)).size} thuật toán · ${runs.length} lần chạy`, `Algorithm speed · ${new Set(runs.map((run) => run.algorithm)).size} algorithms · ${runs.length} runs`)}</h3>
        <SpeedSection ctx={ctx} runs={runs} />
      </>}
    </div>
  );
}

/* ---------- quick look: a right-side panel instead of scrolling away (Databricks detail pane) ---------- */

export function OptionSheet({ ctx, alt, rank, committed, viewingId, onClose, onSchedule, onCompare, onCommit, onEdit }: {
  ctx: WorkspaceCtx; alt: Alternative | null; rank: number | null; committed: boolean; viewingId: string | null;
  onClose: () => void; onSchedule: (id: string) => void; onCompare: (id: string) => void; onCommit: (id: string) => void; onEdit?: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <Sheet open={alt !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
        {alt && <>
          <SheetHeader className="border-b">
            <div className="flex items-center gap-2">
              {rank != null ? <Badge variant={rank === 1 ? "success" : "secondary"}>#{rank}</Badge> : <Badge variant="outline">{t("ngoài đề xuất", "not recommended")}</Badge>}
              {committed && <Badge variant="info"><CheckCircle2 />{t("Đã chốt", "Committed")}</Badge>}
            </div>
            <SheetTitle className="text-lg">{ctx.displayName(alt.id)}</SheetTitle>
            <SheetDescription>{algorithmInfo(alt.algorithm).label} · {solverStatusLabel(alt.run.solver_status)}</SheetDescription>
          </SheetHeader>
          <div className="grid gap-4 overflow-y-auto p-4">
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-md border bg-border">
              <Fact label={t("Đúng hạn", "On time")} warn={alt.late > 0}>{ctx.nOrders - alt.late}/{ctx.nOrders}</Fact>
              <Fact label={t("Tổng trễ", "Total lateness")} warn={alt.late > 0}>{hours(lateMinutes(alt, ctx.input))}</Fact>
              <Fact label={t("Thiếu tồn an toàn", "Safety shortfall")} warn={(alt.metrics.safety_shortfall ?? 0) > 0}>{fmtN(alt.metrics.safety_shortfall ?? 0)}</Fact>
              <Fact label={t("Chi phí vận hành", "Operating cost")}>{fmtCost(opsCost(alt, ctx.weights))}</Fact>
              <Fact label={t("Ca máy mở", "Machine shifts open")}>{alt.shifts.size}</Fact>
              <Fact label={t("Chuẩn bị máy", "Setup")}>{hours(alt.metrics.setup_minutes ?? 0)}</Fact>
            </dl>
            {rank != null && <p className="text-sm text-muted-foreground">{rankReason(ctx, alt.id)}</p>}
            <section className="grid gap-1">
              <h4 className="text-xs font-semibold text-muted-foreground">{t("Thuật toán", "Algorithm")}</h4>
              <p className="text-sm text-muted-foreground">{algorithmInfo(alt.algorithm).note}</p>
            </section>
            {alt.run.validation && (
              <p className={cn("rounded-md px-3 py-2 text-sm", alt.run.validation.valid ? "bg-success-soft text-success" : "bg-danger-soft text-destructive")}>
                {alt.run.validation.valid ? t("Qua bộ kiểm độc lập", "Passed the independent validator") : t("Không qua bộ kiểm độc lập", "Failed the independent validator")} · {alt.run.validation.operations_checked ?? alt.run.operations.length} {t("lượt", "operations")}
              </p>
            )}
            <TechLine alt={alt} />
            <Link href={`/runs/${alt.id}`} className="text-sm font-medium text-primary hover:underline">{t("Mở chi tiết lần chạy", "Open run details")} →</Link>
          </div>
          <SheetFooter className="mt-auto flex-row flex-wrap border-t">
            <Button onClick={() => onSchedule(alt.id)}><CalendarRange />{t("Xem lịch", "View schedule")}</Button>
            {viewingId && viewingId !== alt.id && <Button variant="outline" onClick={() => onCompare(alt.id)}><GitCompare />{t("So với lịch đang xem", "Compare with current")}</Button>}
            {onEdit && <Button variant="outline" onClick={() => onEdit(alt.id)}><Pencil />{t("Sửa tay", "Edit")}</Button>}
            <Button variant="outline" onClick={() => onCommit(alt.id)}><CheckCircle2 />{t("Chốt", "Commit")}</Button>
          </SheetFooter>
        </>}
      </SheetContent>
    </Sheet>
  );
}

/** Seed, budget and optimality gap: for whoever needs to reproduce or judge the run, kept out of the planner's way. */
function TechLine({ alt }: { alt: Alternative }) {
  const { t } = useI18n();
  const gap = optimalityGap(alt.run);
  return (
    <p className="text-xs text-muted-foreground">
      {t("Kỹ thuật", "Technical")}: seed {alt.run.seed} · {t("ngân sách", "budget")} {alt.run.time_budget_seconds}s
      {gap != null && <> · {t("cách tối ưu", "optimality gap")} {gapText(gap)}</>}
    </p>
  );
}

function Fact({ label, warn, children }: { label: string; warn?: boolean; children: ReactNode }) {
  return (
    <div className="bg-card px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("text-base font-semibold tabular-nums", warn && "text-warning")}>{children}</dd>
    </div>
  );
}
