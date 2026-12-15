import React, { useMemo, useState } from 'react';
import {
  Counter,
  CounterDayAssignment,
  DayDwsAssignment,
  Employee,
  Shift,
  SlotAssignment,
  WeeklyScheduleEntry,
} from '../../types';
import {
  addDaysToDateStr,
  formatDisplayDate,
  formatDisplayDayMonth,
  getDaysInWeek,
} from '../../utils/dateUtils';
import { storageService } from '../../services/storageService';
import { excelService, isOffShift } from '../../services/excelService';
import { getCounterZone } from '../../services/zoneTrackingService';
import { useToast } from '../common/ToastContainer';
import {
  AlertTriangle,
  ArrowUpDown,
  Download,
  Search,
  Users,
  X,
} from 'lucide-react';

interface WeeklyEmployeeCounterMatrixPanelProps {
  currentMonday: string;
  employees: Employee[];
  counters: Counter[];
  shifts: Shift[];
  weeklySchedule: WeeklyScheduleEntry[];
  assignmentsMap: Record<string, DayDwsAssignment>;
}

type WeekScopeMode = 'previous' | 'current';
type MatrixFilterMode = 'all' | 'worked' | 'unassigned' | 'zone_warning';
type SortMode = 'catalog' | 'name_asc' | 'name_desc';

interface DayCellInfo {
  status: 'assigned' | 'unassigned' | 'off';
  displayText: string;
  tooltip: string;
  counterNumbers: string[];
  zones: string[];
  shiftCode?: string;
  isStreakWarning?: boolean;
  streakWarningLabel?: string;
}

interface ZoneStreakAlert {
  zone: string;
  streakDays: number;
  startIdx: number;
  endIdx: number;
  rangeLabel: string; // e.g. "T2–T4"
  summaryText: string; // e.g. "Siêu thị · 3 ngày (T2–T4)"
}

interface EmployeeMatrixRow {
  employee: Employee;
  cells: DayCellInfo[];
  workedDaysCount: number;
  assignedDaysCount: number;
  unassignedDaysCount: number;
  zoneStreakAlerts: ZoneStreakAlert[];
  zoneWarningSummary: string;
}

const SHORT_DAY_LABELS: Record<number, string> = {
  1: 'T2',
  2: 'T3',
  3: 'T4',
  4: 'T5',
  5: 'T6',
  6: 'T7',
  7: 'CN',
};

function isGenericSttId(id?: string): boolean {
  return /^\d{1,3}$/.test((id || '').trim());
}

function normalizeText(value?: string): string {
  return (value || '').trim().toLowerCase();
}

function formatCounterLabel(counter: Counter | undefined, counterId: string): string {
  const raw = counter?.counterNumber || counterId;
  return raw.replace(/\s+/g, ' ').trim();
}

export const WeeklyEmployeeCounterMatrixPanel: React.FC<WeeklyEmployeeCounterMatrixPanelProps> = ({
  currentMonday,
  employees,
  counters,
  shifts,
  weeklySchedule,
  assignmentsMap,
}) => {
  const { success, error } = useToast();

  const previousMonday = useMemo(
    () => addDaysToDateStr(currentMonday, -7),
    [currentMonday]
  );

  // Default to previous week ("tuần vừa qua") if it has schedule/assignment data; otherwise current week
  const [weekScope, setWeekScope] = useState<WeekScopeMode>(() => {
    const prevSched = storageService.getWeeklySchedule(previousMonday);
    const prevDays = getDaysInWeek(previousMonday);
    const prevHasAssign = prevDays.some((d) => {
      const asg = storageService.getAssignment(d.dateStr);
      return Boolean(asg && asg.assignments && Object.keys(asg.assignments).length > 0);
    });
    return prevSched.length > 0 || prevHasAssign ? 'previous' : 'current';
  });

  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<MatrixFilterMode>('all');
  const [sortMode, setSortMode] = useState<SortMode>('catalog');

  const targetMonday = weekScope === 'previous' ? previousMonday : currentMonday;
  const daysInTargetWeek = useMemo(() => getDaysInWeek(targetMonday), [targetMonday]);

  const previousWeekRangeLabel = useMemo(() => {
    return `${formatDisplayDayMonth(previousMonday)} – ${formatDisplayDayMonth(
      addDaysToDateStr(previousMonday, 6)
    )}`;
  }, [previousMonday]);

  const currentWeekRangeLabel = useMemo(() => {
    return `${formatDisplayDayMonth(currentMonday)} – ${formatDisplayDayMonth(
      addDaysToDateStr(currentMonday, 6)
    )}`;
  }, [currentMonday]);

  const targetWeekFullLabel = useMemo(() => {
    return `${formatDisplayDate(targetMonday)} – ${formatDisplayDate(
      addDaysToDateStr(targetMonday, 6)
    )}`;
  }, [targetMonday]);

  // Lookup maps
  const shiftMap = useMemo(() => {
    const map = new Map<string, Shift>();
    shifts.forEach((s) => {
      map.set((s.shiftCode || '').toUpperCase().trim(), s);
    });
    return map;
  }, [shifts]);

  const counterMap = useMemo(() => {
    const map = new Map<string, Counter>();
    counters.forEach((c) => map.set(c.id, c));
    return map;
  }, [counters]);

  // Load schedule & assignments for the selected target week (timezone-safe via getDaysInWeek)
  const targetWeekData = useMemo(() => {
    const scheduleEntries =
      weekScope === 'current'
        ? weeklySchedule
        : storageService.getWeeklySchedule(targetMonday);

    const dayAssignments: Record<string, DayDwsAssignment | null> = {};
    daysInTargetWeek.forEach((d) => {
      dayAssignments[d.dateStr] =
        weekScope === 'current'
          ? assignmentsMap[d.dateStr] || storageService.getAssignment(d.dateStr)
          : storageService.getAssignment(d.dateStr);
    });

    return { scheduleEntries, dayAssignments };
  }, [weekScope, targetMonday, daysInTargetWeek, weeklySchedule, assignmentsMap]);

  // Active employees only ("danh sách các nhân viên hiện đang làm việc")
  const activeEmployees = useMemo(() => {
    return employees.filter((emp) => !emp.isResigned);
  }, [employees]);

  // Build matrix rows for all active employees across T2 -> CN
  const allMatrixRows = useMemo<EmployeeMatrixRow[]>(() => {
    // Pre-index assignments per date -> per employee for fast O(1) lookup
    type AssignedSlotHit = {
      counterId: string;
      counterLabel: string;
      zone: string;
      slotLabel: string;
      shiftCode: string;
    };

    const assignedByDateAndKey = new Map<string, Map<string, AssignedSlotHit[]>>();

    daysInTargetWeek.forEach((day) => {
      const dayAsg = targetWeekData.dayAssignments[day.dateStr];
      const empSlotMap = new Map<string, AssignedSlotHit[]>();

      if (dayAsg && dayAsg.assignments) {
        const sortedCounterEntries = Object.entries(dayAsg.assignments).sort(([aId], [bId]) => {
          const orderA = counterMap.get(aId)?.order ?? 9999;
          const orderB = counterMap.get(bId)?.order ?? 9999;
          return orderA - orderB;
        });

        sortedCounterEntries.forEach(([counterId, rawCa]) => {
          const ca = rawCa as CounterDayAssignment;
          if (!ca) return;

          const counterObj = counterMap.get(counterId);
          const counterLabel = formatCounterLabel(counterObj, counterId);
          const zone = getCounterZone(counterObj || counterId);

          const slotCandidates: Array<{ label: string; data?: SlotAssignment | null }> = [
            { label: 'Sáng', data: ca.morning },
            { label: 'Sáng 2', data: ca.morning2 },
            { label: 'Chiều', data: ca.afternoon },
            { label: 'Chiều 2', data: ca.afternoon2 },
          ];

          slotCandidates.forEach(({ label, data }) => {
            if (!data || (!data.employeeName && !data.employeeId)) return;

            const hit: AssignedSlotHit = {
              counterId,
              counterLabel,
              zone,
              slotLabel: label,
              shiftCode: data.shiftCode || '',
            };

            const nameKey = normalizeText(data.employeeName);
            const idKey = normalizeText(data.employeeId);

            if (nameKey) {
              const mapKey = `name:${nameKey}`;
              if (!empSlotMap.has(mapKey)) empSlotMap.set(mapKey, []);
              empSlotMap.get(mapKey)!.push(hit);
            }
            if (idKey && !isGenericSttId(idKey)) {
              const mapKey = `id:${idKey}`;
              if (!empSlotMap.has(mapKey)) empSlotMap.set(mapKey, []);
              empSlotMap.get(mapKey)!.push(hit);
            }
          });
        });
      }

      assignedByDateAndKey.set(day.dateStr, empSlotMap);
    });

    // Pre-index schedule entries per date
    const scheduleByDate = new Map<string, WeeklyScheduleEntry[]>();
    targetWeekData.scheduleEntries.forEach((entry) => {
      if (!entry.date) return;
      if (!scheduleByDate.has(entry.date)) scheduleByDate.set(entry.date, []);
      scheduleByDate.get(entry.date)!.push(entry);
    });

    const isShiftOffEntry = (entry: WeeklyScheduleEntry): boolean => {
      if (entry.isOff) return true;
      const code = (entry.shiftCode || '').toUpperCase().trim();
      if (!code) return true;
      const sObj = shiftMap.get(code);
      if (sObj) {
        return (
          Boolean(sObj.isOff) ||
          sObj.category === 'off' ||
          isOffShift(sObj.shiftCode, sObj.shiftType, sObj.startTime, sObj.endTime)
        );
      }
      return isOffShift(code, '');
    };

    return activeEmployees.map((emp) => {
      const empIdNorm = normalizeText(emp.employeeId);
      const empNameNorm = normalizeText(emp.fullName);
      const isExcluded = storageService.isEmployeeExcluded(emp.fullName, emp.employeeId);

      let workedDaysCount = 0;
      let assignedDaysCount = 0;
      let unassignedDaysCount = 0;

      const cells: DayCellInfo[] = daysInTargetWeek.map((day) => {
        const dayAssignMap = assignedByDateAndKey.get(day.dateStr);
        const hitsById = empIdNorm && !isGenericSttId(empIdNorm) ? dayAssignMap?.get(`id:${empIdNorm}`) : undefined;
        const hitsByName = empNameNorm ? dayAssignMap?.get(`name:${empNameNorm}`) : undefined;
        const hits = hitsById && hitsById.length > 0 ? hitsById : hitsByName || [];

        const daySchedEntries = (scheduleByDate.get(day.dateStr) || []).filter((e) => {
          const eId = normalizeText(e.employeeId);
          const eName = normalizeText(e.employeeName);
          if (empIdNorm && !isGenericSttId(empIdNorm) && eId && !isGenericSttId(eId) && eId === empIdNorm) {
            return true;
          }
          return Boolean(empNameNorm && eName === empNameNorm);
        });

        const workingEntry = daySchedEntries.find((e) => !isShiftOffEntry(e));
        const offEntry = !workingEntry ? daySchedEntries[0] : undefined;

        if (hits.length > 0) {
          // Deduplicate counter labels and zones while keeping order
          const uniqueCounters: string[] = [];
          const uniqueZones: string[] = [];
          hits.forEach((h) => {
            if (!uniqueCounters.includes(h.counterLabel)) {
              uniqueCounters.push(h.counterLabel);
            }
            if (h.zone && !uniqueZones.includes(h.zone)) {
              uniqueZones.push(h.zone);
            }
          });

          const displayText = uniqueCounters.join(' / ');
          const tooltipParts = hits.map(
            (h) => `Quầy ${h.counterLabel} (${h.zone} · ${h.slotLabel}${h.shiftCode ? ` · ${h.shiftCode}` : ''})`
          );

          workedDaysCount++;
          assignedDaysCount++;

          return {
            status: 'assigned',
            displayText,
            tooltip: tooltipParts.join(' | '),
            counterNumbers: uniqueCounters,
            zones: uniqueZones,
            shiftCode: hits[0].shiftCode || workingEntry?.shiftCode,
          };
        }

        if (workingEntry && !isExcluded) {
          workedDaysCount++;
          unassignedDaysCount++;
          return {
            status: 'unassigned',
            displayText: 'Chưa xếp',
            tooltip: `Có ca ${workingEntry.shiftCode} nhưng chưa phân quầy`,
            counterNumbers: [],
            zones: [],
            shiftCode: workingEntry.shiftCode,
          };
        }

        // Off shift, excluded, or no shift on that day -> "-"
        const offReason = isExcluded
          ? 'Không phân quầy'
          : offEntry?.shiftCode
          ? `Nghỉ (${offEntry.shiftCode})`
          : 'Không có ca làm việc';

        return {
          status: 'off',
          displayText: '-',
          tooltip: offReason,
          counterNumbers: [],
          zones: [],
          shiftCode: offEntry?.shiftCode,
        };
      });

      // Detect 3+ consecutive days in the same zone for non-SUP employees
      const zoneStreakAlerts: ZoneStreakAlert[] = [];
      if (!emp.isSup) {
        const distinctZones = new Set<string>();
        cells.forEach((cell) => {
          cell.zones.forEach((z) => distinctZones.add(z));
        });

        distinctZones.forEach((zoneName) => {
          let runStart = -1;

          const flushRun = (endIdx: number) => {
            if (runStart === -1) return;
            const len = endIdx - runStart + 1;
            if (len >= 3) {
              const startDay = SHORT_DAY_LABELS[daysInTargetWeek[runStart].dayIndex] || 'T2';
              const endDay = SHORT_DAY_LABELS[daysInTargetWeek[endIdx].dayIndex] || 'CN';
              const rangeLabel = `${startDay}–${endDay}`;
              const summaryText = `${zoneName} · ${len} ngày liên tiếp (${rangeLabel})`;

              zoneStreakAlerts.push({
                zone: zoneName,
                streakDays: len,
                startIdx: runStart,
                endIdx,
                rangeLabel,
                summaryText,
              });

              for (let k = runStart; k <= endIdx; k++) {
                cells[k].isStreakWarning = true;
                cells[k].streakWarningLabel = summaryText;
                cells[k].tooltip = `${cells[k].tooltip} | Cảnh báo: Đứng khu vực ${summaryText}`;
              }
            }
            runStart = -1;
          };

          cells.forEach((cell, idx) => {
            if (cell.status === 'assigned' && cell.zones.includes(zoneName)) {
              if (runStart === -1) runStart = idx;
            } else {
              flushRun(idx - 1);
            }
          });
          flushRun(cells.length - 1);
        });
      }

      return {
        employee: emp,
        cells,
        workedDaysCount,
        assignedDaysCount,
        unassignedDaysCount,
        zoneStreakAlerts,
        zoneWarningSummary: zoneStreakAlerts.map((a) => a.summaryText).join('; '),
      };
    });
  }, [activeEmployees, daysInTargetWeek, targetWeekData, counterMap, shiftMap]);

  // Summary counts for filter tabs & empty-state detection
  const summaryStats = useMemo(() => {
    const totalActive = allMatrixRows.length;
    const workedCount = allMatrixRows.filter((r) => r.workedDaysCount > 0).length;
    const unassignedStaffCount = allMatrixRows.filter((r) => r.unassignedDaysCount > 0).length;
    const zoneWarningCount = allMatrixRows.filter((r) => r.zoneStreakAlerts.length > 0).length;
    const totalAssignedCells = allMatrixRows.reduce((sum, r) => sum + r.assignedDaysCount, 0);
    return {
      totalActive,
      workedCount,
      unassignedStaffCount,
      zoneWarningCount,
      totalAssignedCells,
    };
  }, [allMatrixRows]);

  // Apply search, filter, and sort
  const filteredRows = useMemo(() => {
    const q = normalizeText(searchQuery);

    let list = allMatrixRows.filter((row) => {
      if (filterMode === 'worked' && row.workedDaysCount === 0) return false;
      if (filterMode === 'unassigned' && row.unassignedDaysCount === 0) return false;
      if (filterMode === 'zone_warning' && row.zoneStreakAlerts.length === 0) return false;

      if (q) {
        const nameMatch = normalizeText(row.employee.fullName).includes(q);
        const idMatch = normalizeText(row.employee.employeeId).includes(q);
        const counterMatch = row.cells.some((c) =>
          c.counterNumbers.some((num) => normalizeText(num).includes(q))
        );
        const warningMatch = normalizeText(row.zoneWarningSummary).includes(q);
        return nameMatch || idMatch || counterMatch || warningMatch;
      }

      return true;
    });

    if (sortMode === 'name_asc' || sortMode === 'name_desc') {
      list = [...list].sort((a, b) => {
        const cmp = a.employee.fullName.localeCompare(b.employee.fullName, 'vi');
        return sortMode === 'name_asc' ? cmp : -cmp;
      });
    }

    return list;
  }, [allMatrixRows, filterMode, searchQuery, sortMode]);

  const cycleSortMode = () => {
    setSortMode((prev) =>
      prev === 'catalog' ? 'name_asc' : prev === 'name_asc' ? 'name_desc' : 'catalog'
    );
  };

  const handleExportExcel = () => {
    try {
      const dayHeaders = daysInTargetWeek.map(
        (d) => `${SHORT_DAY_LABELS[d.dayIndex] || d.dayName} (${d.dayFormatted})`
      );

      excelService.exportEmployeeCounterMatrixToExcel({
        weekMonday: targetMonday,
        weekRangeLabel: targetWeekFullLabel,
        dayHeaders,
        rows: filteredRows.map((r) => ({
          employeeId: r.employee.employeeId,
          fullName: r.employee.fullName,
          isSup: r.employee.isSup,
          dayCells: r.cells.map((c) => (c.status === 'assigned' ? c.displayText : c.status === 'unassigned' ? `Chưa xếp (${c.shiftCode || ''})` : '-')),
          workedDaysCount: r.workedDaysCount,
          zoneWarning: r.zoneWarningSummary || '-',
        })),
      });

      success(`Đã xuất Excel bảng theo dõi quầy nhân viên tuần ${targetWeekFullLabel}`);
    } catch (err) {
      console.error('Export employee counter matrix failed:', err);
      error('Không thể xuất file Excel. Vui lòng thử lại.');
    }
  };

  return (
    <section
      id="weekly-employee-counter-matrix"
      aria-label="Theo dõi quầy làm việc nhân viên theo tuần"
      className="neu-panel p-4 sm:p-5 space-y-4"
    >
      {/* 1. Header Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-200/80 pb-3.5">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h3 className="text-sm sm:text-base font-bold text-slate-900 tracking-tight">
              Theo dõi quầy đứng của nhân viên trong tuần
            </h3>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span className="text-xs font-medium text-teal-800 tabular-nums">
              {summaryStats.totalActive} nhân sự đang làm việc
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
            Tuần hiển thị: <strong className="text-slate-700 font-medium">{targetWeekFullLabel}</strong>
            <span className="mx-1.5 text-slate-300">·</span>
            Hiển thị số quầy đã đứng nếu có ca làm việc, ngày nghỉ hiển thị &ldquo;-&rdquo;
          </p>
        </div>

        {/* Right Controls: Week Switcher + Excel Export */}
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center p-1 bg-slate-100 rounded-lg border border-slate-200/80 text-xs"
            role="group"
            aria-label="Chọn tuần theo dõi"
          >
            <button
              type="button"
              id="btn-matrix-week-previous"
              onClick={() => setWeekScope('previous')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                weekScope === 'previous'
                  ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title={`Xem tuần trước (${previousWeekRangeLabel})`}
            >
              Tuần trước ({previousWeekRangeLabel})
            </button>
            <button
              type="button"
              id="btn-matrix-week-current"
              onClick={() => setWeekScope('current')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap ${
                weekScope === 'current'
                  ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title={`Xem tuần đang chọn (${currentWeekRangeLabel})`}
            >
              Tuần đang xem ({currentWeekRangeLabel})
            </button>
          </div>

          <button
            type="button"
            id="btn-export-employee-counter-matrix"
            onClick={handleExportExcel}
            disabled={filteredRows.length === 0}
            className="neu-button-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 rounded-lg cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            title="Xuất bảng theo dõi vị trí quầy nhân viên ra file Excel"
          >
            <Download className="w-3.5 h-3.5 text-slate-500" />
            <span>Xuất Excel</span>
          </button>
        </div>
      </div>

      {/* 2. Search & Filter Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            id="input-search-matrix-employee"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm theo tên, mã NV hoặc số quầy (vd: 114)..."
            className="neu-inset w-full pl-8 pr-8 py-1.5 text-xs text-slate-800 placeholder:text-slate-400"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
              aria-label="Xóa tìm kiếm"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg border border-slate-200/80 text-xs self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setFilterMode('all')}
            className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
              filterMode === 'all'
                ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Tất cả ({summaryStats.totalActive})
          </button>
          <button
            type="button"
            onClick={() => setFilterMode('worked')}
            className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
              filterMode === 'worked'
                ? 'bg-white text-slate-900 shadow-2xs font-semibold'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Có lịch làm ({summaryStats.workedCount})
          </button>
          {summaryStats.unassignedStaffCount > 0 && (
            <button
              type="button"
              onClick={() => setFilterMode('unassigned')}
              className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                filterMode === 'unassigned'
                  ? 'bg-white text-amber-800 shadow-2xs font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Chưa xếp đủ ({summaryStats.unassignedStaffCount})
            </button>
          )}
          {summaryStats.zoneWarningCount > 0 && (
            <button
              type="button"
              id="btn-filter-matrix-zone-warning"
              onClick={() => setFilterMode('zone_warning')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                filterMode === 'zone_warning'
                  ? 'bg-amber-600 text-white shadow-2xs font-semibold'
                  : 'text-amber-800 hover:bg-amber-50'
              }`}
              title="Lọc nhân viên (không phải SUP) đứng cùng 1 khu vực 3 ngày liên tiếp trở lên"
            >
              <AlertTriangle className="w-3 h-3" />
              <span>Cảnh báo 3 ngày ({summaryStats.zoneWarningCount})</span>
            </button>
          )}
        </div>
      </div>

      {/* 3. Zone Streak Warning Summary Banner (Non-SUP 3+ consecutive days in 1 zone) */}
      {summaryStats.zoneWarningCount > 0 && (
        <div className="px-3.5 py-2.5 rounded-lg border border-amber-200 bg-amber-50/75 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
          <div className="flex items-start sm:items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
            <span>
              Có <strong className="font-bold">{summaryStats.zoneWarningCount} nhân viên</strong> (không phải SUP) đứng cùng 1 khu vực từ <strong>3 ngày liên tiếp</strong> trở lên trong tuần này.
            </span>
          </div>
          <button
            type="button"
            onClick={() =>
              setFilterMode((prev) => (prev === 'zone_warning' ? 'all' : 'zone_warning'))
            }
            className="text-amber-900 hover:text-amber-950 font-semibold underline underline-offset-2 cursor-pointer whitespace-nowrap"
          >
            {filterMode === 'zone_warning' ? 'Hiển thị tất cả' : 'Chỉ xem danh sách cảnh báo'}
          </button>
        </div>
      )}

      {/* 3b. Notice if selected week has no assignment records yet */}
      {summaryStats.totalAssignedCells === 0 && (
        <div className="px-3.5 py-2.5 rounded-lg border border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
          <span>
            Tuần <strong>{targetWeekFullLabel}</strong> chưa có dữ liệu phân quầy được lưu.
          </span>
          <button
            type="button"
            onClick={() => setWeekScope(weekScope === 'previous' ? 'current' : 'previous')}
            className="text-teal-700 hover:text-teal-900 font-semibold underline underline-offset-2 cursor-pointer"
          >
            {weekScope === 'previous'
              ? `Chuyển sang Tuần đang xem (${currentWeekRangeLabel})`
              : `Chuyển sang Tuần trước (${previousWeekRangeLabel})`}
          </button>
        </div>
      )}

      {/* 4. Data Table */}
      {activeEmployees.length === 0 ? (
        <div className="py-10 text-center border border-dashed border-slate-200 rounded-xl bg-slate-50/50">
          <Users className="w-7 h-7 text-slate-300 mx-auto mb-2" />
          <p className="text-sm font-semibold text-slate-700">Chưa có danh sách nhân viên đang làm việc</p>
          <p className="text-xs text-slate-500 mt-1">
            Hãy nhập danh mục nhân viên ở mục Cài đặt để theo dõi lịch sử đứng quầy theo tuần.
          </p>
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="py-8 text-center border border-slate-200 rounded-xl bg-slate-50/40">
          <p className="text-xs font-medium text-slate-600">
            Không tìm thấy nhân viên nào phù hợp với bộ lọc hiện tại.
          </p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setFilterMode('all');
            }}
            className="mt-2 text-xs font-semibold text-teal-700 hover:text-teal-900 underline underline-offset-2 cursor-pointer"
          >
            Đặt lại bộ lọc
          </button>
        </div>
      ) : (
        <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
          <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
            <table className="w-full border-collapse text-xs tabular-nums">
              <thead className="sticky top-0 z-20 bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-2.5 text-center font-semibold w-10 border-r border-slate-200/70">
                    STT
                  </th>
                  <th className="py-2.5 px-3 text-left font-semibold min-w-[180px] sticky left-0 z-30 bg-slate-50 border-r border-slate-200">
                    <button
                      type="button"
                      onClick={cycleSortMode}
                      className="inline-flex items-center gap-1.5 text-slate-700 hover:text-teal-800 cursor-pointer font-semibold"
                      title="Bấm để sắp xếp theo họ tên"
                    >
                      <span>Họ tên</span>
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </button>
                  </th>
                  {daysInTargetWeek.map((day) => {
                    const shortLabel = SHORT_DAY_LABELS[day.dayIndex] || day.dayName;
                    const isWeekend = day.dayIndex === 6 || day.dayIndex === 7;
                    return (
                      <th
                        key={day.dateStr}
                        className={`py-2 px-2 text-center font-semibold min-w-[72px] border-r border-slate-200/70 last:border-r-0 ${
                          isWeekend ? 'bg-slate-100/70 text-slate-800' : ''
                        }`}
                      >
                        <div className="text-xs font-bold leading-tight">{shortLabel}</div>
                        <div className="text-[10px] font-normal text-slate-400 mt-0.5">
                          {day.dayFormatted}
                        </div>
                      </th>
                    );
                  })}
                  <th className="py-2.5 px-2.5 text-right font-semibold min-w-[74px] border-l border-slate-200">
                    Ngày làm
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRows.map((row, idx) => {
                  const hasWarning = row.zoneStreakAlerts.length > 0;
                  return (
                    <tr
                      key={`${row.employee.employeeId}_${row.employee.fullName}`}
                      className={`group transition-colors ${
                        hasWarning
                          ? 'bg-amber-50/45 hover:bg-amber-50'
                          : 'hover:bg-teal-50'
                      }`}
                    >
                      <td className="py-2 px-2.5 text-center text-slate-400 border-r border-slate-100">
                        {idx + 1}
                      </td>

                      <td
                        className={`py-2 px-3 text-left sticky left-0 z-10 border-r border-slate-200 transition-colors ${
                          hasWarning
                            ? 'bg-[#fffbeb] group-hover:bg-amber-50'
                            : 'bg-white group-hover:bg-teal-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900 whitespace-nowrap">
                            {row.employee.fullName}
                          </span>
                          {row.employee.isSup && (
                            <span className="text-[10px] font-semibold text-teal-700 shrink-0">
                              SUP
                            </span>
                          )}
                        </div>
                        {row.employee.employeeId && (
                          <div className="text-[11px] text-slate-400 font-mono leading-tight">
                            {row.employee.employeeId}
                          </div>
                        )}
                        {hasWarning && (
                          <div
                            className="mt-1 flex items-center gap-1 text-[11px] font-medium text-amber-800 whitespace-nowrap"
                            title={`Cảnh báo: ${row.zoneWarningSummary}`}
                          >
                            <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                            <span>{row.zoneWarningSummary}</span>
                          </div>
                        )}
                      </td>

                      {row.cells.map((cell, dayIdx) => {
                        const isWeekend = dayIdx === 5 || dayIdx === 6;
                        const cellBgClass = cell.isStreakWarning
                          ? 'bg-amber-100/75'
                          : isWeekend
                          ? 'bg-slate-50/50'
                          : '';

                        return (
                          <td
                            key={daysInTargetWeek[dayIdx].dateStr}
                            title={cell.tooltip}
                            className={`py-2 px-2 text-center border-r border-slate-100 whitespace-nowrap ${cellBgClass}`}
                          >
                            {cell.status === 'assigned' ? (
                              <span
                                className={`inline-flex items-center justify-center gap-1 font-mono ${
                                  cell.isStreakWarning
                                    ? 'font-bold text-amber-950'
                                    : 'font-semibold text-slate-900'
                                }`}
                              >
                                <span>{cell.displayText}</span>
                                {cell.isStreakWarning && (
                                  <AlertTriangle
                                    className="w-3 h-3 text-amber-600 shrink-0"
                                    aria-label="Cảnh báo 3 ngày liên tiếp cùng khu vực"
                                  />
                                )}
                              </span>
                            ) : cell.status === 'unassigned' ? (
                              <span className="text-[11px] font-medium text-amber-700">
                                Chưa xếp
                              </span>
                            ) : (
                              <span className="text-slate-400">-</span>
                            )}
                          </td>
                        );
                      })}

                      <td className="py-2 px-2.5 text-right border-l border-slate-200 font-mono">
                        <span
                          className={
                            row.workedDaysCount > 0
                              ? 'font-semibold text-slate-800'
                              : 'text-slate-400'
                          }
                        >
                          {row.workedDaysCount}/7
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
};
