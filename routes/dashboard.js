// ==============================
// routes/dashboard.js - ダッシュボード・フィードバック・リンク・テストデバッグ
// ==============================
const router = require("express").Router();
const moment = require("moment-timezone");
const {
  User,
  Employee,
  Attendance,
  Goal,
  LeaveRequest,
  PayrollSlip,
  PayrollRun,
  SemiAnnualFeedback,
  ApprovalRequest,
  BoardPost,
  PretestSubmission,
} = require("../models");
const { requireLogin, isAdmin } = require("../middleware/auth");
const {
  computeAIRecommendations,
  computeSemiAnnualGrade,
  escapeHtml,
} = require("../lib/helpers");
const { renderPage } = require("../lib/renderPage");
const { t } = require("../lib/i18n");
const { getPersonalizedLayout } = require("../services/uiOptimizer");
const {
  getAttendanceMissingForDate,
  getTokyoDate,
  getManagerEmployeeFilter,
} = require("../lib/attendanceMissing");

// 勤怠ステータス（日本語DB値 → i18nスラグ）マッピング
const ATTENDANCE_STATUS_KEY = {
  正常: "normal",
  遅刻: "late",
  早退: "early_leave",
  欠勤: "absent",
  有休: "paid_leave",
  午前休: "morning_off",
  午後休: "afternoon_off",
  休暇: "day_off",
};

// 「。」の直後で改行して表示するためのヘルパー（HTMLエスケープ込み）
function escapeHtmlBr(text) {
  const { escapeHtml } = require("../lib/helpers");
  return escapeHtml(text || "").replace(/。/g, "。<br>");
}

router.get("/dashboard", requireLogin, async (req, res) => {
  try {
    const lang = req.lang || "ja";
    const user = await User.findById(req.session.userId);
    const employee = await Employee.findOne({ userId: user._id });
    req.session.user = user;
    req.session.employee = employee;

    // DBから実際のサマリー/アクティビティを取得して表示
    const now = moment().tz("Asia/Tokyo");
    const firstDayOfMonth = now.clone().startOf("month").toDate();
    const firstDayOfNextMonth = now
      .clone()
      .add(1, "month")
      .startOf("month")
      .toDate();

    // 出勤サマリー（当月）
    const monthlyAttendances = await Attendance.find({
      userId: user._id,
      date: { $gte: firstDayOfMonth, $lt: firstDayOfNextMonth },
    }).sort({ date: 1 });
    const workDays = monthlyAttendances.filter(
      (a) => a.status !== "欠勤",
    ).length;
    const late = monthlyAttendances.filter((a) => a.status === "遅刻").length;
    const earlyLeave = monthlyAttendances.filter(
      (a) => a.status === "早退",
    ).length;
    const overtime = Math.round(
      monthlyAttendances.reduce((s, a) => s + (a.overtimeHours || 0), 0),
    );
    const attendanceSummary = { workDays, late, earlyLeave, overtime };

    // 欠勤数（当月）
    const absentCount = monthlyAttendances.filter(
      (a) => a.status === "欠勤",
    ).length;

    // 承認待ち申請数（全体）
    const approvalPendingCount = await ApprovalRequest.countDocuments({
      status: "pending",
    });

    // 過去30日間の平均承認時間（時間単位）と未処理平均経過時間
    const since30 = now.clone().subtract(30, "days").startOf("day").toDate();
    const approvalAgg = await ApprovalRequest.aggregate([
      {
        $match: {
          requestedAt: { $exists: true, $ne: null },
          processedAt: { $exists: true, $ne: null },
          processedAt: { $gte: since30 },
        },
      },
      {
        $project: {
          durationHours: {
            $divide: [
              { $subtract: ["$processedAt", "$requestedAt"] },
              1000 * 60 * 60,
            ],
          },
        },
      },
      {
        $group: {
          _id: null,
          avgHours: { $avg: "$durationHours" },
          count: { $sum: 1 },
        },
      },
    ]);
    const avgApprovalHours =
      approvalAgg && approvalAgg[0] && approvalAgg[0].avgHours != null
        ? Math.round(approvalAgg[0].avgHours * 10) / 10
        : null;
    const approvalProcessedCount =
      approvalAgg && approvalAgg[0] ? approvalAgg[0].count : 0;
    const pendingReqs = await ApprovalRequest.find({
      status: "pending",
    }).lean();
    const pendingAvgHours = pendingReqs.length
      ? Math.round(
          (pendingReqs.reduce(
            (s, r) =>
              s + (Date.now() - new Date(r.requestedAt)) / (1000 * 60 * 60),
            0,
          ) /
            pendingReqs.length) *
            10,
        ) / 10
      : null;

    // 目標サマリー
    const goals = await Goal.find({ ownerId: employee._id }).lean();
    const goalPersonal =
      goals && goals.length
        ? Math.round(
            goals.reduce((s, g) => s + (g.progress || 0), 0) / goals.length,
          )
        : null;
    const goalSummary = { personal: goalPersonal, team: 65 };
    // 目標 KPI
    const goalsTotal = goals ? goals.length : 0;
    const goalsCompleted = goals
      ? goals.filter(
          (g) => g.status === "completed" || (g.progress || 0) >= 100,
        ).length
      : 0;
    const goalsOverdue = goals
      ? goals.filter(
          (g) =>
            g.deadline &&
            new Date(g.deadline) < now.toDate() &&
            g.status !== "completed",
        ).length
      : 0;
    const goalsInProgress = Math.max(0, goalsTotal - goalsCompleted);

    // 休暇サマリー
    const leavePendingCount = await LeaveRequest.countDocuments({
      userId: user._id,
      status: "pending",
    });
    const leaveUpcomingCount = await LeaveRequest.countDocuments({
      userId: user._id,
      startDate: { $gte: now.toDate() },
    });
    const leaveSummary = {
      pending: leavePendingCount,
      upcoming: leaveUpcomingCount,
    };
    const leaveApprovedCount = await LeaveRequest.countDocuments({
      userId: user._id,
      status: "approved",
    });
    const leaveRejectedCount = await LeaveRequest.countDocuments({
      userId: user._id,
      status: "rejected",
    });

    // 給与サマリー（簡易）
    const payrollPending = await PayrollSlip.countDocuments({
      employeeId: employee._id,
      status: { $ne: "paid" },
    });
    const payrollUpcoming = await PayrollRun.countDocuments({ locked: false });
    const payrollSummary = {
      pending: payrollPending,
      upcoming: payrollUpcoming,
    };
    // 給与 KPI: 未払合計（簡易）
    const unpaidSlips = await PayrollSlip.find({
      status: { $ne: "paid" },
    }).lean();
    const unpaidTotalNet =
      unpaidSlips.reduce((s, p) => s + (p.net || 0), 0) || 0;
    const unpaidCount = unpaidSlips.length;
    const paidCount = await PayrollSlip.countDocuments({
      employeeId: employee._id,
      status: "paid",
    });

    // 勤怠の内訳（当月）
    const attendanceNormal = Math.max(
      0,
      attendanceSummary.workDays -
        attendanceSummary.late -
        attendanceSummary.earlyLeave -
        absentCount,
    );

    // 通知: 掲示板・休暇・勤怠・目標の最新イベントをまとめる
    const recentPosts = await BoardPost.find()
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();
    const recentLeaves = await LeaveRequest.find({})
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();
    const recentGoals = await Goal.find({ ownerId: employee._id })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();
    const recentAttendances = await Attendance.find({ userId: user._id })
      .sort({ date: -1 })
      .limit(7)
      .lean();

    let notifications = [];
    notifications.push(
      ...recentPosts.map((p) => ({
        message: t("dashboard.activity_board", lang, { title: p.title }),
        date: p.createdAt || p.updatedAt || new Date(),
      })),
    );
    notifications.push(
      ...recentLeaves.map((l) => ({
        message: t("dashboard.activity_leave", lang, {
          name: l.name,
          leaveType: l.leaveType,
          status: l.status,
        }),
        date: l.createdAt,
      })),
    );
    notifications.push(
      ...recentGoals.map((g) => ({
        message: t("dashboard.activity_goal", lang, { title: g.title }),
        date: g.createdAt,
      })),
    );
    notifications.push(
      ...recentAttendances.map((a) => ({
        message: t("dashboard.activity_attendance", lang, {
          date: moment(a.date).format("YYYY-MM-DD"),
          status: a.status
            ? t(
                `attendance_status.${ATTENDANCE_STATUS_KEY[a.status] || "normal"}`,
                lang,
              )
            : t("dashboard.activity_attendance_default", lang),
        }),
        date: a.date,
      })),
    );

    // 日付でソート
    notifications = notifications
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .map((n) => ({
        message: n.message,
        date: moment(n.date).format("YYYY-MM-DD"),
      }));
    // ページング（表示はサーバーサイドで4件/ページ）
    const activityPage = Math.max(1, parseInt(req.query.activityPage || "1"));
    const activityPageSize = 4;
    const activityTotal = notifications.length;
    const activityPages = Math.max(
      1,
      Math.ceil(activityTotal / activityPageSize),
    );
    const pagedNotifications = notifications.slice(
      (activityPage - 1) * activityPageSize,
      activityPage * activityPageSize,
    );

    // 今日のアクション（動的）
    const todayActions = [];
    if (leaveSummary.pending > 0)
      todayActions.push({ title: "休暇承認", module: "休暇管理" });
    if (payrollSummary.pending > 0)
      todayActions.push({ title: "給与処理確認", module: "給与管理" });
    todayActions.push({ title: "目標確認", module: "目標設定" });

    // 月間カレンダー配列（勤務状況）
    const year = now.year();
    const month = now.month();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const monthCalendar = [];
    const attendanceByDate = {};
    monthlyAttendances.forEach(
      (a) => (attendanceByDate[moment(a.date).format("YYYY-MM-DD")] = a),
    );
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      monthCalendar.push({
        date: dateStr,
        ...(attendanceByDate[dateStr]
          ? {
              type: attendanceByDate[dateStr].status || "work",
              overtime: attendanceByDate[dateStr].overtimeHours || 0,
            }
          : {}),
      });
    }

    // 過去6か月の出勤推移（各月の出勤日数）
    const attendanceTrend = [];
    for (let i = 5; i >= 0; i--) {
      const mStart = now
        .clone()
        .subtract(i, "months")
        .startOf("month")
        .toDate();
      const mEnd = now.clone().subtract(i, "months").endOf("month").toDate();
      const label = now.clone().subtract(i, "months").format("YYYY-MM");
      const count = await Attendance.countDocuments({
        userId: user._id,
        date: { $gte: mStart, $lte: mEnd },
        status: { $ne: "欠勤" },
      });
      attendanceTrend.push({ label, count });
    }

    // AIレコメンデーション（トレンド・予測・異常検知付き）
    const aiRecommendations = computeAIRecommendations({
      attendanceSummary,
      goalSummary,
      leaveSummary,
      payrollSummary,
      monthlyAttendance: monthCalendar,
      attendanceTrend,
      goalsDetail: goals,
      now: now.toDate(),
      lang,
    });

    // 半期評価（予測）を計算
    const semi = await computeSemiAnnualGrade(user._id, employee, lang);

    // ユーザーの過去フィードバック履歴（表示用）
    const feedbackHistory = await SemiAnnualFeedback.find({ userId: user._id })
      .sort({ createdAt: -1 })
      .limit(6)
      .lean();

    // AI操作学習・個人最適化レイアウト取得
    const aiLayout = await getPersonalizedLayout(user._id, lang);

    const isDashboardAdmin = Boolean(
      req.session.isAdmin || user.isAdmin || user.role === "admin",
    );
    const isDashboardManager =
      employee?.orgRole === "manager" ||
      user.role === "manager" ||
      req.session.orgRole === "manager";
    let attendanceMissingMarkup = "";
    if (isDashboardAdmin || isDashboardManager) {
      const missingDate = getTokyoDate(now.toDate());
      const missingEmployees = await getAttendanceMissingForDate(
        missingDate,
        getManagerEmployeeFilter(isDashboardAdmin, employee),
      );
      const missingUserIds = missingEmployees
        .map(({ employee: missingEmployee }) => missingEmployee.userId)
        .filter(Boolean);
      const leaveDateStart = new Date(`${missingDate}T00:00:00.000Z`);
      const leaveDateEnd = new Date(
        leaveDateStart.getTime() + 24 * 60 * 60 * 1000,
      );
      const leaveRequests = missingUserIds.length
        ? await LeaveRequest.find({
            userId: { $in: missingUserIds },
            startDate: { $lt: leaveDateEnd },
            endDate: { $gte: leaveDateStart },
            status: { $in: ["pending", "approved", "rejected"] },
          })
            .select("userId leaveType status")
            .sort({ createdAt: -1 })
            .lean()
        : [];
      const leaveRequestsByUserId = new Map();
      leaveRequests.forEach((request) => {
        const userId = String(request.userId);
        if (!leaveRequestsByUserId.has(userId)) {
          leaveRequestsByUserId.set(userId, []);
        }
        leaveRequestsByUserId.get(userId).push(request);
      });
      const leaveTypeTranslationKeys = {
        有給: "leave.type_paid",
        病欠: "leave.type_sick",
        慶弔: "leave.type_special_label",
        その他: "leave.type_other",
        午前休: "leave.type_am_label",
        午後休: "leave.type_pm_label",
        早退: "leave.early_title",
        時間休暇: "leave.type_hourly",
      };
      const leaveStatusTranslationKeys = {
        pending: "leave.status_pending",
        approved: "leave.status_approved",
        rejected: "leave.status_rejected",
      };
      const departments = new Map();
      missingEmployees.forEach(({ employee: missingEmployee }) => {
        const departmentName = missingEmployee.department || "-";
        if (!departments.has(departmentName))
          departments.set(departmentName, []);
        departments.get(departmentName).push(missingEmployee);
      });
      const departmentRows = [...departments.entries()]
        .map(
          ([departmentName, members]) => `
          <tr><th colspan="3" style="background:#f5f7f8;text-align:left">${escapeHtml(departmentName)} (${members.length})</th></tr>
          ${members
            .map((missingEmployee) => {
              const requests =
                leaveRequestsByUserId.get(String(missingEmployee.userId)) || [];
              const leaveStatus = requests.length
                ? requests
                    .map((request) => {
                      const typeKey =
                        leaveTypeTranslationKeys[request.leaveType];
                      const statusKey =
                        leaveStatusTranslationKeys[request.status];
                      const leaveType = typeKey
                        ? t(typeKey, lang)
                        : request.leaveType;
                      const status = statusKey
                        ? t(statusKey, lang)
                        : request.status;
                      return `${escapeHtml(leaveType)} (${escapeHtml(status)})`;
                    })
                    .join("<br>")
                : escapeHtml(
                    t("dashboard.attendance_missing_leave_none", lang),
                  );
              return `
            <tr>
              <td>${escapeHtml(missingEmployee.name || "")}</td>
              <td>${escapeHtml(missingEmployee.employeeId || "")}</td>
              <td>${leaveStatus}</td>
            </tr>`;
            })
            .join("")}`,
        )
        .join("");
      attendanceMissingMarkup = `
        <section class="card" style="margin-bottom:20px;overflow:hidden">
          <div class="card-head" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <h3><i class="fa-solid fa-clock" style="color:#b45309;margin-right:7px"></i>${t("dashboard.attendance_missing_title", lang)}</h3>
            <span style="font-size:12px;color:var(--c-muted)">${t("dashboard.attendance_missing_date", lang)}: ${escapeHtml(missingDate)} / ${missingEmployees.length}${t("dashboard.attendance_missing_count", lang)}</span>
          </div>
          ${missingEmployees.length ? `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;min-width:480px"><thead><tr><th>${t("dashboard.attendance_missing_employee", lang)}</th><th>${t("dashboard.employee_id", lang)}</th><th>${t("dashboard.attendance_missing_leave_status", lang)}</th></tr></thead><tbody>${departmentRows}</tbody></table></div>` : `<div style="padding:16px;color:var(--c-muted)">${t("dashboard.attendance_missing_none", lang)}</div>`}
        </section>`;
    }

    renderPage(
      req,
      res,
      "ダッシュボード",
      `${employee.name} さん、こんにちは`,
      `
        <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">
        <link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css" rel="stylesheet">
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&display=swap" rel="stylesheet">
        <script src="https://cdn.jsdelivr.net/npm/chart.js@4.3.0/dist/chart.umd.min.js"></script>
        <style>
        /* ── Design tokens ── */
        :root {
            --c-bg: #f7f8fa;
            --c-surface: #ffffff;
            --c-border: #e5e7eb;
            --c-primary: #4338ca;
            --c-primary-light: #eef2ff;
            --c-success: #0f766e;
            --c-success-light: #f0fdfa;
            --c-warn: #b45309;
            --c-warn-light: #fffbeb;
            --c-danger: #be123c;
            --c-danger-light: #fff1f2;
            --c-purple: #7e22ce;
            --c-purple-light: #faf5ff;
            --c-text: #1a1d29;
            --c-muted: #6b7280;
            --c-sub: #9ca3af;
            --radius-lg: 14px;
            --radius-md: 10px;
            --shadow-card: 0 1px 2px rgba(16,24,40,.04), 0 1px 3px rgba(16,24,40,.06);
            --shadow-hover: 0 4px 12px rgba(16,24,40,.08);
        }
        * { box-sizing: border-box; }
        body {
            font-family: 'Inter','Noto Sans JP',system-ui,sans-serif;
            background: var(--c-bg);
            color: var(--c-text);
            font-size: 14px;
        }

        /* ── Layout ── */
        .db-wrap { width: 100%; padding: 0 0 48px; }
        .db-header {
            display: flex; align-items: center; justify-content: space-between; gap: 16px;
            margin-bottom: 22px; flex-wrap: wrap;
            background: var(--c-surface);
            border: 1px solid var(--c-border);
            border-radius: var(--radius-lg);
            padding: 18px 22px;
            box-shadow: var(--shadow-card);
            position: relative;
            overflow: hidden;
        }
        .db-header::before {
            content: '';
            position: absolute; inset: 0;
            background-image: radial-gradient(rgba(99,102,241,.08) 1px, transparent 1px);
            background-size: 16px 16px;
            -webkit-mask-image: linear-gradient(90deg, transparent 0%, transparent 38%, #000 70%, #000 100%);
            mask-image: linear-gradient(90deg, transparent 0%, transparent 38%, #000 70%, #000 100%);
            pointer-events: none;
        }
        .db-header-left { display: flex; align-items: center; gap: 16px; position: relative; z-index: 1; }
        .db-avatar {
            width: 84px; height: 84px; border-radius: 18px; flex-shrink: 0;
            background: linear-gradient(135deg, var(--c-primary-light), #eef2ff);
            display: flex; align-items: center; justify-content: center;
            font-size: 26px; font-weight: 800; color: var(--c-primary);
            overflow: hidden; position: relative;
            box-shadow: 0 10px 24px -8px rgba(99,102,241,.45), 0 0 0 3px #fff, 0 0 0 5px rgba(99,102,241,.25);
        }
        .db-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
        .db-header-left .greeting { font-size: 18px; font-weight: 800; color: var(--c-text); letter-spacing: -0.2px; }
        .db-header-left .sub { font-size: 12.5px; color: var(--c-muted); margin-top: 5px; display: flex; flex-direction: column; gap: 4px; }
        .db-header-left .sub-item { white-space: nowrap; }
        .db-header-left .sub-item i { color: var(--c-sub); margin-right: 3px; width: 13px; text-align: center; }
        .db-header-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; position: relative; z-index: 1; padding-left: 20px; border-left: 1px solid var(--c-border); }
        @media(max-width:768px){ .db-header-right { border-left: none; padding-left: 0; } }
        .live-clock { font-size: 12.5px; color: var(--c-muted); font-variant-numeric: tabular-nums; background: #f3f4f6; padding: 6px 12px; border-radius: 8px; }
        .badge-admin { display: inline-flex; align-items: center; gap: 5px; background: var(--c-danger-light); color: var(--c-danger); font-size: 11px; font-weight: 700; padding: 4px 11px; border-radius: 8px; border: 1px solid #fecdd3; }

        /* ── KPI strip (エンタープライズ業務システム風: モノトーン・実務的) ── */
        .kpi-strip {
            display: flex;
            background: var(--c-surface);
            border: 1px solid var(--c-border);
            border-radius: 4px;
            margin-bottom: 20px;
            overflow: hidden;
        }
        @media(max-width:900px){ .kpi-strip { flex-direction: column; } }

        .kpi-seg {
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 16px 22px;
            position: relative;
            min-width: 0;
        }
        .kpi-seg + .kpi-seg {
            border-left: 1px solid var(--c-border);
        }
        @media(max-width:900px){
            .kpi-seg + .kpi-seg { border-left: none; border-top: 1px solid var(--c-border); }
        }
        .kpi-icon { display: none; }
        .kpi-seg-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
        .kpi-label {
            font-size: 11px; font-weight: 600; color: var(--c-muted);
            letter-spacing: .2px;
            display: flex; align-items: center; gap: 6px;
        }
        .kpi-label::before {
            content: "";
            display: inline-block; width: 6px; height: 6px; border-radius: 1px;
            background: var(--kpi-accent, #94a3b8);
        }
        .kpi-value { font-size: 26px; font-weight: 700; color: #1a2332; letter-spacing: -.4px; line-height: 1.15; font-variant-numeric: tabular-nums; }
        .kpi-sub { font-size: 12px; color: var(--c-muted); display: flex; flex-wrap: wrap; gap: 0; align-items: center; }
        .kpi-sub .kpi-tag {
            display: inline-flex; align-items: center;
            color: var(--c-muted);
            font-size: 12px; font-weight: 400;
            white-space: nowrap;
            padding-right: 10px; margin-right: 10px;
            border-right: 1px solid var(--c-border);
        }
        .kpi-sub .kpi-tag:last-child { border-right: none; padding-right: 0; margin-right: 0; }
        .kpi-bar { height: 3px; background: #e9ebef; overflow: hidden; margin-top: 4px; width: 100%; }
        .kpi-bar-fill { height: 100%; background: var(--kpi-accent, #475569); transition: width .3s ease; }
        .kpi-link {
            font-size: 12px; font-weight: 500; text-decoration: none;
            display: inline-flex; align-items: center; gap: 4px;
            margin-top: 4px;
            color: var(--c-primary);
            width: fit-content;
        }
        .kpi-link:hover { text-decoration: underline; }
        .kpi-link i { font-size: 9px; }
        .kpi-seg.accent-blue   { --kpi-accent: #475569; }
        .kpi-seg.accent-warn   { --kpi-accent: #92722a; }
        .kpi-seg.accent-green  { --kpi-accent: #2f6f5e; }
        .kpi-seg.accent-danger { --kpi-accent: #8a3a4a; }

        /* ── Main body grid ── */
        .db-body { display: grid; grid-template-columns: 1fr 300px; gap: 20px; }
        @media(max-width:960px){ .db-body { grid-template-columns: minmax(0,1fr); min-width: 0; } }

        /* ── Panel (旧カードUIを廃止: ボーダー付きフラットパネルへ刷新) ── */
        .card {
            background: var(--c-surface);
            border: 1px solid var(--c-border);
            border-radius: var(--radius-md);
            overflow: hidden;
        }
        .card-head {
            display: flex; align-items: center; justify-content: space-between;
            padding: 15px 20px;
            background: #fafbfc;
            border-bottom: 1px solid var(--c-border);
        }
        .card-head h3 { font-size: 13.5px; font-weight: 700; margin: 0; display: flex; align-items: center; gap: 8px; letter-spacing: 0; color: var(--c-text); }
        .card-head h3 i { font-size: 12px; width: 26px; height: 26px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; background: var(--c-primary-light); margin-right: 0 !important; }
        .card-head a.see-all {
            font-size: 11.5px; color: var(--c-primary); text-decoration: none; font-weight: 700;
        }
        .card-head a.see-all:hover { text-decoration: underline; }
        .card-body { padding: 16px 20px; }
        @media(max-width:600px){ .card-body { padding: 12px 10px; } }

        /* ── Quick actions ── */
        .qa-grid {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        }
        .qa-btn {
            position: relative;
            display: flex; flex-direction: row; align-items: center;
            gap: 9px; padding: 9px 14px 9px 10px;
            border-radius: 9px;
            border: 1px solid var(--c-border);
            background: #fff;
            color: var(--c-text); text-decoration: none;
            font-weight: 600; font-size: 12.5px;
            transition: border-color .15s ease, background .15s ease;
        }
        .qa-btn:hover {
            background: #fafbfc;
            text-decoration: none;
        }
        .qa-btn .qa-icon {
            width: 26px; height: 26px; border-radius: 7px;
            display: flex; align-items: center; justify-content: center;
            font-size: 12px; flex-shrink: 0;
        }
        .qa-btn .qa-label { font-size: 12.5px; font-weight: 600; letter-spacing: 0; line-height: 1.3; }
        @media(max-width:600px){
            .qa-grid { gap: 6px; }
            .qa-btn { padding: 7px 10px 7px 8px; font-size: 11.5px; }
            .qa-btn .qa-icon { width: 22px; height: 22px; font-size: 10px; }
        }

        /* color themes (アイコン背景のみ着色、ボタン自体はフラット) */
        .qa-btn.qa-blue   .qa-icon { background: var(--c-primary-light); color: var(--c-primary); }
        .qa-btn.qa-orange .qa-icon { background: var(--c-warn-light); color: var(--c-warn); }
        .qa-btn.qa-green  .qa-icon { background: var(--c-success-light); color: var(--c-success); }
        .qa-btn.qa-purple .qa-icon { background: var(--c-purple-light); color: var(--c-purple); }
        .qa-btn.qa-cyan   .qa-icon { background: #ecfeff; color: #0e7490; }
        .qa-btn.qa-rose   .qa-icon { background: var(--c-danger-light); color: var(--c-danger); }
        .qa-btn.qa-amber  .qa-icon { background: var(--c-warn-light); color: var(--c-warn); }

        /* ── Activity feed ── */
        .activity-feed { display: flex; flex-direction: column; }
        .activity-item { display: flex; align-items: flex-start; gap: 12px; padding: 12px 20px; border-bottom: 1px solid #f3f4f6; }
        .activity-item:last-child { border-bottom: none; }
        .activity-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; margin-top: 5px; }
        .activity-item .act-title { font-size: 13px; font-weight: 500; color: var(--c-text); }
        .activity-item .act-date  { font-size: 11px; color: var(--c-sub); margin-top: 2px; }

        /* ── AI recommendations ── */
        .ai-item {
            display: flex; align-items: flex-start; gap: 14px;
            padding: 14px 20px; border-bottom: 1px solid #f3f4f6;
        }
        .ai-item:last-child { border-bottom: none; }
        .ai-icon-wrap { width: 34px; height: 34px; border-radius: 9px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 15px; }
        .ai-content { flex: 1; min-width: 0; }
        .ai-title { font-size: 13px; font-weight: 600; margin-bottom: 2px; }
        .ai-desc  { font-size: 12px; color: var(--c-muted); }
        .ai-btn { display: inline-block; margin-top: 8px; padding: 4px 12px; border-radius: 6px; font-size: 12px; font-weight: 600; background: var(--c-primary); color: #fff; text-decoration: none; transition: background .15s; }
        .ai-btn:hover { background: #1d4ed8; }
        .ai-conf { font-size: 11px; color: var(--c-sub); font-weight: 500; }

        /* ── Right sidebar ── */
        .side-section { margin-bottom: 16px; }
        .side-section:last-child { margin-bottom: 0; }

        /* Summary rows */
        .sum-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid #f3f4f6; }
        .sum-row:last-child { border-bottom: none; }
        .sum-icon { width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 13px; flex-shrink: 0; }
        .sum-text .sum-label { font-size: 12px; color: var(--c-muted); }
        .sum-text .sum-val { font-size: 14px; font-weight: 700; color: var(--c-text); }
        .sum-text .sum-sub { font-size: 11px; color: var(--c-sub); }

        /* Board posts */
        .post-item { display: flex; align-items: flex-start; gap: 10px; padding: 11px 0; border-bottom: 1px solid #f3f4f6; }
        .post-item:last-child { border-bottom: none; }
        .post-avatar { width: 30px; height: 30px; border-radius: 8px; background: linear-gradient(135deg,#2563eb,#7c3aed); display: flex; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: 12px; flex-shrink: 0; }
        .post-title { font-size: 13px; font-weight: 600; color: var(--c-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
        .post-meta  { font-size: 11px; color: var(--c-sub); }
        .post-item a { text-decoration: none; }
        .post-item a:hover .post-title { color: var(--c-primary); }

        /* Trend chart card */
        .trend-card { margin-top: 20px; }

        /* Semi evaluation */
        .semi-card { margin-top: 20px; }
        /* 自己評価グリッド: モバイルで星サイズを確保 */
        @media(max-width:480px){
            .sf-star { font-size: 19px !important; }
            .sf-stars { gap: 2px !important; }
        }
        .semi-grade-badge {
            display: inline-flex; align-items: center; gap: 6px;
            background: linear-gradient(135deg,#2563eb,#7c3aed);
            color: #fff; font-size: 13px; font-weight: 700;
            padding: 4px 14px; border-radius: 999px;
        }
        .semi-score-bar { height: 6px; background: var(--c-border); border-radius: 999px; margin-top: 8px; overflow: hidden; }
        .semi-score-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg,#2563eb,#7c3aed); }
        .semi-breakdown { display: grid; grid-template-columns: repeat(5,1fr); gap: 6px; margin-top: 12px; }
        .semi-bd-item { background: #f8faff; border-radius: 8px; padding: 8px 6px; text-align: center; }
        .semi-bd-item .bd-val { font-size: 15px; font-weight: 800; color: var(--c-primary); }
        .semi-bd-item .bd-key { font-size: 10px; color: var(--c-muted); margin-top: 2px; }
        .semi-feedback-form { margin-top: 14px; padding: 14px; background: #f8faff; border-radius: 10px; border: 1px solid #e0e8ff; }
        .semi-feedback-form > label { font-size: 12px; font-weight: 600; display: block; }
        .semi-feedback-form textarea { width: 100%; min-height: 60px; border: 1px solid var(--c-border); border-radius: 8px; padding: 8px; font-size: 13px; resize: vertical; margin-top: 8px; }
        .semi-feedback-form textarea:focus { outline: none; border-color: var(--c-primary); box-shadow: 0 0 0 3px rgba(37,99,235,.1); }
        .semi-radio-group { display: flex; flex-direction: row; flex-wrap: nowrap; gap: 14px; margin: 8px 0; }
        .semi-radio-group label { display: flex !important; flex-direction: row; align-items: center; gap: 5px; font-size: 13px; font-weight: 400; cursor: pointer; white-space: nowrap; }
        .btn-semi-submit { background: var(--c-primary); color: #fff; border: none; padding: 7px 20px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; transition: background .15s; }
        .btn-semi-submit:hover { background: #1d4ed8; }
        .btn-semi-submit:disabled { background: #93c5fd; cursor: not-allowed; }

        /* Admin block */
        .admin-block {
            background: #fff5f5; border: 1.5px solid #fecaca; border-radius: var(--radius-lg);
            margin-top: 20px; overflow: hidden;
        }
        .admin-block-head { background: #fef2f2; padding: 12px 18px; border-bottom: 1px solid #fecaca; display: flex; align-items: center; gap: 8px; }
        .admin-block-head span { font-size: 13px; font-weight: 700; color: #b91c1c; }
        .admin-qa-grid { display: grid; grid-template-columns: repeat(2,1fr); gap: 8px; padding: 14px; }
        .admin-qa-btn { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-radius: 9px; background: #fff; border: 1px solid #fecaca; color: #7f1d1d; text-decoration: none; font-size: 12px; font-weight: 600; transition: all .15s; }
        .admin-qa-btn:hover { background: #fef2f2; border-color: #dc2626; color: #dc2626; }
        .admin-qa-btn i { color: #dc2626; font-size: 14px; }

        /* Pagination */
        .pager { display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding: 10px 20px 12px; }
        .pager a { font-size: 12px; color: var(--c-primary); text-decoration: none; padding: 4px 10px; border-radius: 6px; border: 1px solid #dbeafe; background: var(--c-primary-light); font-weight: 600; }
        .pager span { font-size: 12px; color: var(--c-muted); }

        /* ── Animated Background Canvas ── */
        #db-bg-canvas {
            position: fixed;
            top: 0; left: 0;
            width: 100vw; height: 100vh;
            pointer-events: none;
            z-index: 0;
        }
        .db-wrap {
            position: relative;
            z-index: 1;
        }

        /* ── モバイル総合修正 ── */
        @media(max-width:768px){
            /* html/body 両方でスクロール封鎖 */
            html, body { overflow-x: hidden; }

            /* グリッド・フレックス 子要素の min-width:auto によるはみ出し防止 */
            .db-wrap, .db-body, .db-body > * { min-width: 0; overflow-x: hidden; }
            .db-wrap .card { padding: 0 !important; min-width: 0; width: 100%; }

            /* カード内インライン flex 行のはみ出し制御 */
            .db-wrap .card > div { min-width: 0; max-width: 100%; box-sizing: border-box; }

            /* canvas */
            canvas { max-width: 100% !important; }

            /* ヘッダー */
            .db-header { flex-direction: column; align-items: flex-start; gap: 8px; }
            .db-header-left .greeting { font-size: 17px; }
            .db-header-right { width: 100%; justify-content: flex-start; }

            /* カードヘッダー・ボディ: 左右16pxでKPIカードと統一 */
            .card-head { flex-wrap: wrap; gap: 6px; padding: 12px 16px 10px; }
            .card-body { padding: 12px 16px !important; }

            /* AI インサイト */
            .ai-item { padding: 10px 16px !important; gap: 8px; }
            .ai-icon-wrap { width: 28px; height: 28px; font-size: 13px; flex-shrink: 0; }
            .ai-content { min-width: 0; overflow: hidden; }

            /* 半期評価 ヒーロー: 縦積みに変更 */
            .semi-hero-flex { flex-direction: column !important; align-items: center !important; gap: 12px !important; }
            .semi-gauge-wrap { width: 80px !important; height: 80px !important; }
            .semi-gauge-wrap svg { width: 80px !important; height: 80px !important; }
            .semi-grade-section { width: 100% !important; }

            /* 半期評価 breakdown: 5列→3列 */
            .semi-breakdown { grid-template-columns: repeat(3,1fr) !important; }

            /* セルフ評価ラジオ: 折り返し許可 */
            .semi-radio-group { flex-wrap: wrap !important; gap: 8px !important; }
            .semi-radio-group label { font-size: 12px !important; }

            /* 掲示板タイトル */
            .post-title { max-width: 100% !important; white-space: normal !important; }
        }
        /* KPI: スマートフォン幅では縦積み */
        @media(max-width:600px){
            .kpi-strip { flex-direction: column; }
            .kpi-seg { padding: 14px 16px !important; }
        }

        /* ── AI最適化ホームセクション ── */
        .ai-home-section {
            margin-bottom: 20px;
            background: linear-gradient(135deg, #faf5ff 0%, #eff6ff 100%);
            border: 1.5px solid #ddd6fe;
            border-radius: 16px;
            padding: 16px 20px 18px;
        }
        .ai-home-header {
            display: flex; align-items: center; justify-content: space-between;
            margin-bottom: 12px; flex-wrap: wrap; gap: 8px;
        }
        .ai-home-title {
            display: flex; align-items: center; gap: 8px;
            font-size: 13px; font-weight: 700; color: var(--c-text);
        }
        .ai-brain-badge {
            display: inline-flex; align-items: center; gap: 5px;
            background: linear-gradient(135deg,#ede9fe,#faf5ff);
            border: 1px solid #ddd6fe; border-radius: 999px;
            padding: 3px 10px; font-size: 11px; font-weight: 700; color: #7c3aed;
        }
        .ai-home-actions { display: flex; align-items: center; gap: 8px; }
        .ai-home-toggle-btn {
            font-size: 11px; color: var(--c-muted); background: none; border: 1px solid var(--c-border);
            border-radius: 6px; padding: 3px 10px; cursor: pointer; transition: all .15s;
        }
        .ai-home-toggle-btn:hover { border-color: var(--c-primary); color: var(--c-primary); }
        .ai-settings-link { font-size: 11px; color: var(--c-muted); text-decoration: none; }
        .ai-settings-link:hover { color: var(--c-primary); }
        .ai-notif-area { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
        .ai-notif-area:empty { display: none; }
        .ai-notif-card {
            display: flex; align-items: center; gap: 10px;
            border-radius: 10px; padding: 10px 12px;
            border: 1px solid var(--card-border);
            background: var(--card-bg);
            animation: notifFadeIn .3s ease;
        }
        @keyframes notifFadeIn { from { opacity:0; transform:translateY(-4px); } to { opacity:1; transform:translateY(0); } }
        .ai-notif-icon {
            width: 34px; height: 34px; border-radius: 8px; flex-shrink: 0;
            display: flex; align-items: center; justify-content: center;
            font-size: 15px;
        }
        .ai-notif-body { flex: 1; min-width: 0; }
        .ai-notif-msg { font-size: 13px; font-weight: 700; color: var(--c-text); }
        .ai-notif-sub { font-size: 11px; color: var(--c-muted); margin-top: 1px; }
        .ai-notif-action {
            font-size: 11px; font-weight: 600; border-radius: 7px;
            padding: 5px 12px; text-decoration: none; flex-shrink: 0;
            border: none; cursor: pointer; transition: opacity .15s;
            color: #fff;
        }
        .ai-notif-action:hover { opacity: .85; color: #fff; }
        .ai-notif-dismiss {
            font-size: 13px; color: var(--c-muted); background: none; border: none;
            cursor: pointer; padding: 2px 4px; flex-shrink: 0;
            line-height: 1; border-radius: 4px; transition: color .15s;
        }
        .ai-notif-dismiss:hover { color: var(--c-text); }

        /* よく使う機能ショートカット */
        .ai-freq-grid {
            display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px;
        }
        .ai-freq-btn {
            display: flex; align-items: center; gap: 8px;
            padding: 9px 16px; border-radius: 10px;
            background: var(--c-surface); border: 1px solid var(--c-border);
            color: var(--c-text); text-decoration: none; font-size: 12px; font-weight: 600;
            box-shadow: 0 1px 4px rgba(0,0,0,.05);
            transition: transform .18s, box-shadow .18s;
        }
        .ai-freq-btn:hover { transform: translateY(-2px); box-shadow: 0 4px 14px rgba(0,0,0,.1); text-decoration: none; color: var(--c-text); }
        .ai-freq-icon {
            width: 28px; height: 28px; border-radius: 7px;
            display: flex; align-items: center; justify-content: center;
            font-size: 12px; color: #fff; flex-shrink: 0;
        }
        .ai-freq-count { font-size: 10px; color: var(--c-sub); font-weight: 500; }

        /* ユーザータイプパネル */
        .ai-type-panel {
            display: flex; align-items: center; gap: 14px;
            padding: 14px 18px; border-radius: 12px;
            border: 1.5px solid; margin-bottom: 14px;
            flex-wrap: wrap; gap: 12px;
        }
        .ai-type-icon {
            width: 40px; height: 40px; border-radius: 10px;
            display: flex; align-items: center; justify-content: center;
            font-size: 17px; flex-shrink: 0;
        }
        .ai-type-content { flex: 1; min-width: 0; }
        .ai-type-title { font-size: 13px; font-weight: 700; margin-bottom: 2px; }
        .ai-type-msg { font-size: 12px; }
        .ai-type-link {
            display: inline-flex; align-items: center; gap: 5px;
            padding: 6px 14px; border-radius: 7px;
            font-size: 12px; font-weight: 700; color: #fff;
            text-decoration: none; transition: opacity .15s; flex-shrink: 0;
        }
        .ai-type-link:hover { opacity: .88; color: #fff; }

        /* AIおすすめ提案 */
        .ai-suggestion-grid {
            display: grid; grid-template-columns: repeat(4,1fr); gap: 10px;
        }
        @media(max-width:900px){ .ai-suggestion-grid { grid-template-columns: repeat(2,1fr); } }
        @media(max-width:500px){ .ai-suggestion-grid { grid-template-columns: 1fr; } }
        .ai-suggest-card {
            background: var(--c-surface); border: 1px solid var(--c-border);
            border-radius: 11px; padding: 12px 14px;
            box-shadow: 0 1px 4px rgba(0,0,0,.05);
            display: flex; flex-direction: column; gap: 6px;
            position: relative;
        }
        .ai-suggest-card:hover { box-shadow: 0 4px 16px rgba(0,0,0,.09); }
        .ai-suggest-icon-row { display: flex; align-items: center; justify-content: space-between; }
        .ai-suggest-icon {
            width: 32px; height: 32px; border-radius: 8px;
            display: flex; align-items: center; justify-content: center;
            font-size: 14px; flex-shrink: 0;
        }
        .ai-suggest-dismiss {
            background: none; border: none; color: var(--c-sub); font-size: 12px;
            cursor: pointer; padding: 2px 4px; border-radius: 4px; transition: color .15s;
        }
        .ai-suggest-dismiss:hover { color: var(--c-danger); }
        .ai-suggest-title { font-size: 12px; font-weight: 700; color: var(--c-text); }
        .ai-suggest-desc { font-size: 11px; color: var(--c-muted); line-height: 1.4; }
        .ai-suggest-link {
            display: inline-flex; align-items: center; gap: 4px;
            font-size: 11px; font-weight: 600; color: var(--c-primary);
            text-decoration: none; margin-top: 2px;
        }
        .ai-suggest-link:hover { text-decoration: underline; }

        /* 業務傾向サマリー */
        .ai-trend-bar {
            display: flex; align-items: center; gap: 10px;
            padding: 10px 16px; background: linear-gradient(135deg,#f5f3ff,#ede9fe);
            border: 1px solid #ddd6fe; border-radius: 10px; margin-bottom: 14px;
            flex-wrap: wrap;
        }
        .ai-trend-bar i { color: #7c3aed; font-size: 14px; flex-shrink: 0; }
        .ai-trend-text { font-size: 12px; color: #5b21b6; flex: 1; }
        .ai-trend-tags { display: flex; gap: 6px; flex-wrap: wrap; }
        .ai-trend-tag {
            background: #fff; border: 1px solid #ddd6fe; border-radius: 999px;
            padding: 2px 10px; font-size: 11px; font-weight: 600; color: #7c3aed;
        }
        </style>

        <canvas id="db-bg-canvas"></canvas>

        <div class="db-wrap">

        <!-- ── Header ── -->
        <div class="db-header">
            <div class="db-header-left">
                <div class="db-avatar">${employee.photo ? `<img src="${escapeHtml(employee.photo)}" alt="">` : escapeHtml((employee.name || "?").charAt(0))}</div>
                <div>
                    <div class="greeting">${t("dashboard.greeting_prefix", lang)}${escapeHtml(employee.name)}${t("dashboard.greeting_suffix", lang)}</div>
                    <div class="sub">
                        <span class="sub-item"><i class="fa-solid fa-id-badge"></i> ${escapeHtml(employee.position || t("dashboard.default_position", lang))}</span>
                        <span class="sub-item"><i class="fa-solid fa-building"></i> ${escapeHtml(employee.department || "")}</span>
                        <span class="sub-item"><i class="fa-solid fa-hashtag"></i> ${t("dashboard.employee_id", lang)} ${escapeHtml(employee.employeeId || "")}</span>
                    </div>
                </div>
            </div>
            <div class="db-header-right">
                ${req.session.isAdmin ? `<span class="badge-admin"><i class="fa-solid fa-shield-halved"></i> ${t("dashboard.admin_badge", lang)}</span>` : ""}
                <div class="live-clock" id="liveClk"></div>
            </div>
        </div>

        <!-- ── メール未認証アラート ── -->
        ${
          !user.email || !user.emailVerified
            ? `
        <div style="background:linear-gradient(135deg,#fef3c7,#fffbeb);border:1.5px solid #f59e0b;border-radius:14px;padding:16px 20px;margin-bottom:20px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px">
          <div style="display:flex;align-items:center;gap:12px">
            <div style="width:42px;height:42px;border-radius:10px;background:#fef3c7;border:1.5px solid #fcd34d;display:flex;align-items:center;justify-content:center;flex-shrink:0">
              <i class="fa-solid fa-envelope" style="color:#d97706;font-size:18px"></i>
            </div>
            <div>
              <div style="font-size:14px;font-weight:700;color:#92400e">${t("email.dashboard_alert_title", lang)}</div>
              <div style="font-size:12px;color:#a16207;margin-top:2px">${t("email.dashboard_alert_desc", lang)}</div>
            </div>
          </div>
          <a href="/email/register" class="btn" style="background:#d97706;color:#fff;font-weight:700;padding:10px 24px;border-radius:10px;text-decoration:none;font-size:13px;white-space:nowrap;box-shadow:0 2px 8px rgba(217,119,6,.3)">
            <i class="fa-solid fa-pen-to-square"></i> ${t("email.dashboard_alert_btn", lang)}
          </a>
        </div>
        `
            : ""
        }

        <!-- ── AI最適化ホームセクション ── -->
        ${
          aiLayout.enabled
            ? `
        <div class="ai-home-section" id="aiHomeSection">
          <div class="ai-home-header">
            <div class="ai-home-title">
              <span class="ai-brain-badge"><i class="fa-solid fa-brain"></i> ${t("dashboard.ai_home_title", lang)}</span>
              <span style="font-size:12px;color:var(--c-muted);font-weight:500">${t("dashboard.ai_home_subtitle", lang)}</span>
            </div>
            <div class="ai-home-actions">
              <button type="button" class="ai-home-toggle-btn" id="aiToggleBtn">
                <i class="fa-solid fa-chevron-up" id="aiToggleIcon"></i> <span id="aiToggleLabel">${t("dashboard.ai_home_collapse", lang)}</span>
              </button>
              <a href="/ai-home-settings" class="ai-settings-link"><i class="fa-solid fa-gear"></i> ${t("dashboard.ai_home_settings", lang)}</a>
            </div>
          </div>
          <div id="aiHomeSectionBody">
            <div id="aiNotifArea" class="ai-notif-area"></div>

            ${
              /* 業務傾向サマリー */ aiLayout.trendSummary
                ? `
            <div class="ai-trend-bar">
              <i class="fa-solid fa-chart-line"></i>
              <span class="ai-trend-text">${t("dashboard.ai_home_recent_features", lang)}</span>
              <div class="ai-trend-tags">
                ${aiLayout.trendSummary.topFeatureNames.map((n) => `<span class="ai-trend-tag">${n}</span>`).join("")}
              </div>
              ${aiLayout.trendSummary.peakLabel ? `<span style="font-size:11px;color:#7c3aed;font-weight:500;margin-left:4px">${t("dashboard.ai_home_peak_period", lang)}${aiLayout.trendSummary.peakLabel}</span>` : ""}
            </div>
            `
                : ""
            }

            ${
              /* ユーザータイプ別パネル */ aiLayout.typePanel
                ? `
            <div class="ai-type-panel" style="background:${aiLayout.typePanel.accentBg};border-color:${aiLayout.typePanel.accentColor}40;">
              <div class="ai-type-icon" style="background:${aiLayout.typePanel.accentColor}20;color:${aiLayout.typePanel.accentColor}">
                <i class="fa-solid ${aiLayout.typePanel.icon}"></i>
              </div>
              <div class="ai-type-content">
                <div class="ai-type-title" style="color:${aiLayout.typePanel.accentColor}">${aiLayout.typePanel.title}</div>
                <div class="ai-type-msg" style="color:${aiLayout.typePanel.accentColor}99">${aiLayout.typePanel.message}</div>
              </div>
              <a href="${aiLayout.typePanel.link}" class="ai-type-link" style="background:${aiLayout.typePanel.accentColor}">
                <i class="fa-solid fa-arrow-right"></i> ${aiLayout.typePanel.linkLabel}
              </a>
            </div>
            `
                : ""
            }

            ${
              /* よく使う機能ショートカット */ aiLayout.topFeatures.length > 0
                ? `
            <div style="font-size:11px;font-weight:600;color:var(--c-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">
              <i class="fa-solid fa-star" style="color:#d97706"></i> ${t("dashboard.ai_home_freq_section", lang)}
            </div>
            <div class="ai-freq-grid">
              ${aiLayout.topFeatures
                .map(
                  (f) => `
              <a href="${f.url}" class="ai-freq-btn" data-feature="${f.feature}" onclick="logBehavior('feature_use','${f.feature}')">
                <div class="ai-freq-icon" style="background:${f.bg};box-shadow:0 3px 8px ${f.shadow}">
                  <i class="fa-solid ${f.icon}"></i>
                </div>
                <div>
                  <div>${f.label}</div>
                  <div class="ai-freq-count">${t("dashboard.ai_home_times_used", lang, { count: f.count })}</div>
                </div>
              </a>`,
                )
                .join("")}
            </div>
            `
                : ""
            }

            ${
              /* AIおすすめ提案 */ aiLayout.suggestions.length > 0
                ? `
            <div style="font-size:11px;font-weight:600;color:var(--c-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px;margin-top:4px">
              <i class="fa-solid fa-lightbulb" style="color:#d97706"></i> ${t("dashboard.ai_home_suggestions_section", lang)}
            </div>
            <div class="ai-suggestion-grid">
              ${aiLayout.suggestions
                .map(
                  (s) => `
              <div class="ai-suggest-card" id="suggest-${s.id}">
                <div class="ai-suggest-icon-row">
                  <div class="ai-suggest-icon" style="background:${s.bgColor};color:${s.color}">
                    <i class="fa-solid ${s.icon}"></i>
                  </div>
                  <button class="ai-suggest-dismiss" title="${t("dashboard.ai_home_dismiss", lang)}" onclick="dismissSuggestion('${s.id}')">
                    <i class="fa-solid fa-xmark"></i>
                  </button>
                </div>
                <div class="ai-suggest-title">${s.title}</div>
                <div class="ai-suggest-desc">${s.desc}</div>
                <a href="${s.link}" class="ai-suggest-link">
                  <i class="fa-solid fa-arrow-right" style="font-size:10px"></i> ${t("dashboard.ai_home_check", lang)}
                </a>
              </div>`,
                )
                .join("")}
            </div>
            `
                : ""
            }

          </div><!-- /aiHomeSectionBody -->
        </div>
        `
            : `
        <!-- AI学習OFF状態: 軽量リンク表示 -->
        <div style="display:flex;align-items:center;gap:8px;padding:8px 14px;background:#f9fafb;border:1px solid var(--c-border);border-radius:10px;margin-bottom:16px;font-size:12px;color:var(--c-muted)">
          <i class="fa-solid fa-brain" style="color:var(--c-sub)"></i>
          ${t("dashboard.ai_home_ai_off", lang)}
          <a href="/ai-home-settings" style="color:var(--c-primary);font-weight:600">${t("dashboard.ai_home_turn_on", lang)}</a>
        </div>
        `
        }

        ${attendanceMissingMarkup}

        <!-- ── KPI Row ── -->
        <div class="kpi-strip">

            <div class="kpi-seg accent-blue">
                <div class="kpi-icon blue"><i class="fa-solid fa-calendar-check"></i></div>
                <div class="kpi-seg-body">
                    <div class="kpi-label">${t("dashboard.kpi_attendance", lang)}</div>
                    <div class="kpi-value">${attendanceSummary.workDays}<span style="font-size:14px;font-weight:500;color:var(--c-muted)"> ${t("dashboard.kpi_attendance_unit", lang)}</span></div>
                    <div class="kpi-sub">
                        <span class="kpi-tag">${t("dashboard.kpi_late", lang)} ${attendanceSummary.late}${t("dashboard.kpi_cases", lang)}</span>
                        <span class="kpi-tag">${t("dashboard.kpi_early_leave", lang)} ${attendanceSummary.earlyLeave}${t("dashboard.kpi_cases", lang)}</span>
                        <span class="kpi-tag">${t("dashboard.kpi_absent", lang)} ${absentCount}${t("dashboard.kpi_days", lang)}</span>
                    </div>
                    <a href="/attendance-main" class="kpi-link">${t("dashboard.btn_attendance", lang)}<i class="fa-solid fa-arrow-right"></i></a>
                </div>
            </div>

            <div class="kpi-seg accent-warn">
                <div class="kpi-icon warn"><i class="fa-solid fa-clock"></i></div>
                <div class="kpi-seg-body">
                    <div class="kpi-label">${t("dashboard.kpi_overtime", lang)}</div>
                    <div class="kpi-value">${attendanceSummary.overtime}<span style="font-size:14px;font-weight:500;color:var(--c-muted)"> h</span></div>
                    <div class="kpi-sub"><span class="kpi-tag">${t("dashboard.kpi_overtime_sub", lang)}</span></div>
                    <canvas id="overtimeSparkline" height="28" style="margin-top:2px;max-width:160px"></canvas>
                </div>
            </div>

            <div class="kpi-seg accent-green">
                <div class="kpi-icon green"><i class="fa-solid fa-bullseye"></i></div>
                <div class="kpi-seg-body">
                    <div class="kpi-label">${t("dashboard.kpi_goals", lang)}</div>
                    <div class="kpi-value">${goalSummary.personal != null ? goalSummary.personal : "—"}<span style="font-size:14px;font-weight:500;color:var(--c-muted)">${goalSummary.personal != null ? " %" : ""}</span></div>
                    <div class="kpi-sub">
                        <span class="kpi-tag">${t("dashboard.kpi_goals_done", lang)} ${goalsCompleted}</span>
                        <span class="kpi-tag">${t("dashboard.kpi_goals_ongoing", lang)} ${goalsInProgress}</span>
                        <span class="kpi-tag">${t("dashboard.kpi_goals_overdue", lang)} ${goalsOverdue}</span>
                    </div>
                    ${goalSummary.personal != null ? `<div class="kpi-bar"><div class="kpi-bar-fill" style="width:${Math.min(100, goalSummary.personal)}%"></div></div>` : `<div style="font-size:11px;color:var(--c-sub);margin-top:2px">${t("dashboard.kpi_goals_register", lang)}</div>`}
                    <a href="/goals" class="kpi-link">${t("dashboard.btn_goals", lang)}<i class="fa-solid fa-arrow-right"></i></a>
                </div>
            </div>

            <div class="kpi-seg ${leaveSummary.pending > 0 ? "accent-warn" : "accent-green"}">
                <div class="kpi-icon ${leaveSummary.pending > 0 ? "warn" : "green"}"><i class="fa-solid fa-umbrella-beach"></i></div>
                <div class="kpi-seg-body">
                    <div class="kpi-label">${t("dashboard.kpi_leave", lang)}</div>
                    <div class="kpi-value">${leaveSummary.pending}<span style="font-size:14px;font-weight:500;color:var(--c-muted)"> ${t("dashboard.kpi_leave_unit", lang)}</span></div>
                    <div class="kpi-sub">
                        <span class="kpi-tag">${t("dashboard.kpi_leave_pending", lang)}</span>
                        <span class="kpi-tag">${t("dashboard.kpi_leave_approved", lang)} ${leaveApprovedCount}</span>
                        <span class="kpi-tag">${t("dashboard.kpi_leave_upcoming", lang)} ${leaveSummary.upcoming}</span>
                    </div>
                    <a href="/leave/my-requests" class="kpi-link">${t("dashboard.btn_leave", lang)}<i class="fa-solid fa-arrow-right"></i></a>
                </div>
            </div>

        </div><!-- /kpi-strip -->

        <!-- ── Body ── -->
        <div class="db-body">
        <main style="display:flex;flex-direction:column;gap:20px;">

            <!-- Quick Actions -->
            <div class="card">
                <div class="card-head"><h3><i class="fa-solid fa-bolt" style="color:var(--c-warn);margin-right:7px"></i>${t("dashboard.section_quick_actions", lang)}</h3></div>
                <div class="card-body">
                    <div class="qa-grid">
                        <a href="/attendance-main" class="qa-btn qa-blue">
                            <div class="qa-icon"><i class="fa-solid fa-business-time"></i></div>
                            <span class="qa-label">${t("dashboard.qa_attendance", lang)}</span>
                        </a>
                        <a href="/leave/apply" class="qa-btn qa-orange">
                            <div class="qa-icon"><i class="fa-solid fa-calendar-plus"></i></div>
                            <span class="qa-label">${t("dashboard.qa_leave", lang)}</span>
                        </a>
                        <a href="/goals" class="qa-btn qa-green">
                            <div class="qa-icon"><i class="fa-solid fa-bullseye"></i></div>
                            <span class="qa-label">${t("dashboard.qa_goals", lang)}</span>
                        </a>
                        <a href="/hr/daily-report" class="qa-btn qa-purple">
                            <div class="qa-icon"><i class="fa-solid fa-pen-to-square"></i></div>
                            <span class="qa-label">${t("dashboard.qa_daily", lang)}</span>
                        </a>
                        <a href="/hr/payroll" class="qa-btn qa-cyan">
                            <div class="qa-icon"><i class="fa-solid fa-yen-sign"></i></div>
                            <span class="qa-label">${t("dashboard.qa_payroll", lang)}</span>
                        </a>
                        <a href="/board/new" class="qa-btn qa-rose">
                            <div class="qa-icon"><i class="fa-solid fa-comments"></i></div>
                            <span class="qa-label">${t("dashboard.qa_board", lang)}</span>
                        </a>
                        <a href="/overtime/new" class="qa-btn qa-amber">
                            <div class="qa-icon"><i class="fa-solid fa-clock"></i></div>
                            <span class="qa-label">${t("dashboard.qa_overtime", lang)}</span>
                        </a>
                    </div>
                </div>
            </div>

            <!-- AI Recommendations -->
            <div class="card">
                <div class="card-head">
                    <h3><i class="fa-solid fa-wand-magic-sparkles" style="color:var(--c-purple);margin-right:7px"></i>${t("dashboard.section_ai", lang)}</h3>
                    <span style="font-size:11px;background:linear-gradient(135deg,#7c3aed,#2563eb);color:#fff;padding:3px 10px;border-radius:999px;font-weight:700;letter-spacing:.3px">✦ AI ENGINE</span>
                </div>
                <div style="padding:10px 20px 6px;background:#faf8ff;border-bottom:1px solid #ede9fe">
                    <div style="font-size:12px;color:#6d28d9;font-weight:600"><i class="fa-solid fa-circle-info" style="margin-right:5px"></i>${t("dashboard.ai_desc", lang)}</div>
                </div>
                <div>
                    ${
                      aiRecommendations.length === 0
                        ? `
                    <div style="padding:28px 20px;text-align:center;color:var(--c-muted)">
                        <i class="fa-solid fa-circle-check" style="font-size:28px;color:var(--c-success);margin-bottom:10px;display:block"></i>
                        <div style="font-weight:600;font-size:14px">${t("dashboard.ai_good_title", lang)}</div>
                        <div style="font-size:12px;margin-top:4px">${t("dashboard.ai_good_sub", lang)}</div>
                    </div>`
                        : aiRecommendations
                            .map((r, i) => {
                              const tagStyles = {
                                danger: {
                                  bg: "#fef2f2",
                                  border: "#fecaca",
                                  iconBg: "#fef2f2",
                                  iconColor: "#dc2626",
                                  badgeBg: "#dc2626",
                                  badgeText: t("dashboard.badge_danger", lang),
                                },
                                warn: {
                                  bg: "#fffbeb",
                                  border: "#fde68a",
                                  iconBg: "#fffbeb",
                                  iconColor: "#d97706",
                                  badgeBg: "#d97706",
                                  badgeText: t("dashboard.badge_warn", lang),
                                },
                                success: {
                                  bg: "#f0fdf4",
                                  border: "#bbf7d0",
                                  iconBg: "#f0fdf4",
                                  iconColor: "#16a34a",
                                  badgeBg: "#16a34a",
                                  badgeText: t("dashboard.badge_success", lang),
                                },
                                purple: {
                                  bg: "#faf5ff",
                                  border: "#e9d5ff",
                                  iconBg: "#faf5ff",
                                  iconColor: "#7c3aed",
                                  badgeBg: "#7c3aed",
                                  badgeText: t("dashboard.badge_ai", lang),
                                },
                                info: {
                                  bg: "#eff6ff",
                                  border: "#bfdbfe",
                                  iconBg: "#eff6ff",
                                  iconColor: "#2563eb",
                                  badgeBg: "#2563eb",
                                  badgeText: t("dashboard.badge_info", lang),
                                },
                              };
                              const tag = tagStyles[r.tag] || tagStyles.info;
                              const iconClass = r.icon || "fa-lightbulb";
                              return `
                        <div class="ai-item" style="background:${tag.bg};border-left:3px solid ${tag.badgeBg};margin:0;border-radius:0${i === 0 ? ";border-top-left-radius:0;border-top-right-radius:0" : ""}">
                            <div class="ai-icon-wrap" style="background:white;border:1.5px solid ${tag.border};color:${tag.iconColor}">
                                <i class="fa-solid ${iconClass}"></i>
                            </div>
                            <div class="ai-content">
                                <div style="display:flex;align-items:center;gap:8px;margin-bottom:3px">
                                    <div class="ai-title">${escapeHtml(r.title)}</div>
                                    <span style="font-size:10px;font-weight:700;background:${tag.badgeBg};color:#fff;padding:1px 7px;border-radius:999px;flex-shrink:0">${tag.badgeText}</span>
                                </div>
                                <div class="ai-desc">${escapeHtmlBr(r.description)}</div>
                                <div style="display:flex;align-items:center;gap:10px;margin-top:8px">
                                    <a href="${escapeHtml(r.link)}" class="ai-btn" style="background:${tag.badgeBg}">${t("dashboard.ai_check", lang)}</a>
                                    <span class="ai-conf"><i class="fa-solid fa-brain" style="font-size:9px;margin-right:3px"></i>${t("dashboard.ai_confidence", lang)} ${r.confidence}%</span>
                                </div>
                            </div>
                        </div>`;
                            })
                            .join("")
                    }
                </div>
                <div style="padding:10px 20px;border-top:1px solid var(--c-border);background:#f9f9ff;display:flex;align-items:center;justify-content:space-between">
                    <span style="font-size:11px;color:var(--c-muted)"><i class="fa-solid fa-rotate" style="margin-right:4px"></i>${t("dashboard.ai_realtime", lang)}</span>
                    <span style="font-size:11px;color:var(--c-primary);font-weight:600">${aiRecommendations.length} ${t("dashboard.ai_insights_count", lang)}</span>
                </div>
            </div>

            <!-- Attendance Trend -->
            <div class="card trend-card">
                <div class="card-head">
                    <h3><i class="fa-solid fa-chart-area" style="color:var(--c-primary);margin-right:7px"></i>${t("dashboard.section_trend", lang)} <span style="font-size:10px;font-weight:700;background:#eff6ff;color:#2563eb;padding:2px 7px;border-radius:999px;margin-left:6px">${t("dashboard.trend_ai_badge", lang)}</span></h3>
                    <a href="/attendance-main" class="see-all">${t("dashboard.trend_detail", lang)}</a>
                </div>
                <div class="card-body">
                    <canvas id="trendChart" height="90"></canvas>
                    ${(() => {
                      const counts = attendanceTrend.map((t) => t.count);
                      if (counts.length < 2) return "";
                      const last = counts[counts.length - 1];
                      const prev = counts[counts.length - 2];
                      const diff = last - prev;
                      const avg =
                        Math.round(
                          (counts.reduce((s, v) => s + v, 0) / counts.length) *
                            10,
                        ) / 10;
                      const max = Math.max(...counts);
                      const min = Math.min(...counts);
                      const trendLabel =
                        diff > 2
                          ? t("dashboard.trend_rise", lang)
                          : diff < -2
                            ? t("dashboard.trend_fall", lang)
                            : t("dashboard.trend_flat", lang);
                      const trendColor =
                        diff > 2
                          ? "#16a34a"
                          : diff < -2
                            ? "#dc2626"
                            : "#d97706";
                      return `<div style="margin-top:10px;padding:10px 12px;background:#f8faff;border-radius:8px;border:1px solid #e0e8ff">
                            <div style="display:flex;gap:20px;flex-wrap:wrap">
                                <div style="font-size:12px"><span style="color:var(--c-muted)">${t("dashboard.trend_label", lang)}</span> <strong style="color:${trendColor}">${trendLabel}</strong></div>
                                <div style="font-size:12px"><span style="color:var(--c-muted)">${t("dashboard.trend_avg", lang)}</span> <strong>${avg}${t("dashboard.trend_days", lang)}</strong></div>
                                <div style="font-size:12px"><span style="color:var(--c-muted)">${t("dashboard.trend_max", lang)}</span> <strong style="color:#16a34a">${max}${t("dashboard.kpi_days", lang)}</strong></div>
                                <div style="font-size:12px"><span style="color:var(--c-muted)">${t("dashboard.trend_min", lang)}</span> <strong style="color:#dc2626">${min}${t("dashboard.kpi_days", lang)}</strong></div>
                            </div>
                        </div>`;
                    })()}
                </div>
            </div>

            <!-- Semi-Annual Evaluation -->
            <div class="card semi-card">
                <div class="card-head">
                    <h3><i class="fa-solid fa-robot" style="color:var(--c-purple);margin-right:7px"></i>${t("dashboard.section_semi", lang)}</h3>
                </div>
                <div class="card-body">

                    <!-- ── スコアヒーローエリア ── -->
                    ${(() => {
                      const sc = semi.score;
                      const gr = semi.grade;
                      const scoreColor =
                        sc >= 96
                          ? "#9333ea"
                          : sc >= 88
                            ? "#7c3aed"
                            : sc >= 78
                              ? "#16a34a"
                              : sc >= 67
                                ? "#2563eb"
                                : sc >= 55
                                  ? "#0891b2"
                                  : sc >= 43
                                    ? "#d97706"
                                    : sc >= 28
                                      ? "#ea580c"
                                      : "#dc2626";
                      const scoreBg =
                        sc >= 96
                          ? "#faf5ff"
                          : sc >= 88
                            ? "#f3effe"
                            : sc >= 78
                              ? "#f0fdf4"
                              : sc >= 67
                                ? "#eff6ff"
                                : sc >= 55
                                  ? "#ecfeff"
                                  : sc >= 43
                                    ? "#fffbeb"
                                    : sc >= 28
                                      ? "#fff7ed"
                                      : "#fef2f2";
                      const scoreBdr =
                        sc >= 96
                          ? "#e9d5ff"
                          : sc >= 88
                            ? "#ddd6fe"
                            : sc >= 78
                              ? "#bbf7d0"
                              : sc >= 67
                                ? "#bfdbfe"
                                : sc >= 55
                                  ? "#a5f3fc"
                                  : sc >= 43
                                    ? "#fde68a"
                                    : sc >= 28
                                      ? "#fed7aa"
                                      : "#fecaca";
                      const gradeLabel =
                        sc >= 96
                          ? t("dashboard.grade_top", lang)
                          : sc >= 88
                            ? t("dashboard.grade_excellent", lang)
                            : sc >= 78
                              ? t("dashboard.grade_good", lang)
                              : sc >= 67
                                ? t("dashboard.grade_above_avg", lang)
                                : sc >= 55
                                  ? t("dashboard.grade_avg", lang)
                                  : sc >= 43
                                    ? t(
                                        "dashboard.grade_needs_improvement",
                                        lang,
                                      )
                                    : sc >= 28
                                      ? t("dashboard.grade_low", lang)
                                      : t("dashboard.grade_warning", lang);
                      const nextGrade =
                        sc >= 96
                          ? null
                          : sc >= 88
                            ? { name: "S+", need: 96 - sc }
                            : sc >= 78
                              ? { name: "S", need: 88 - sc }
                              : sc >= 67
                                ? { name: "A+", need: 78 - sc }
                                : sc >= 55
                                  ? { name: "A", need: 67 - sc }
                                  : sc >= 43
                                    ? { name: "B+", need: 55 - sc }
                                    : sc >= 28
                                      ? { name: "B", need: 43 - sc }
                                      : { name: "C", need: 28 - sc };
                      const circumference = 2 * Math.PI * 54; // r=54
                      const dashOffset = circumference * (1 - sc / 100);
                      return `
                    <div style="background:${scoreBg};border:1.5px solid ${scoreBdr};border-radius:16px;padding:20px 16px 16px;margin-bottom:16px">
                        <div class="semi-hero-flex" style="display:flex;align-items:center;gap:16px">
                            <!-- SVGサークルゲージ -->
                            <div class="semi-gauge-wrap" style="flex-shrink:0;position:relative;width:120px;height:120px">
                                <svg class="semi-gauge-svg" width="120" height="120" viewBox="0 0 120 120" style="transform:rotate(-90deg)">
                                    <circle cx="60" cy="60" r="54" fill="none" stroke="#e5e7eb" stroke-width="10"/>
                                    <circle cx="60" cy="60" r="54" fill="none" stroke="${scoreColor}" stroke-width="10"
                                        stroke-dasharray="${circumference.toFixed(2)}"
                                        stroke-dashoffset="${dashOffset.toFixed(2)}"
                                        stroke-linecap="round"
                                        style="transition:stroke-dashoffset 1s ease"/>
                                </svg>
                                <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center">
                                    <span style="font-size:30px;font-weight:900;color:${scoreColor};line-height:1">${sc}</span>
                                    <span style="font-size:10px;color:#9ca3af;font-weight:500">${t("dashboard.score_suffix", lang)}</span>
                                </div>
                            </div>
                            <!-- グレード＋ラベル -->
                            <div class="semi-grade-section" style="flex:1;min-width:0">
                                <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
                                    <span style="font-size:36px;font-weight:900;color:${scoreColor};line-height:1">${escapeHtml(gr)}</span>
                                    <div>
                                        <div style="font-size:13px;font-weight:700;color:${scoreColor}">${gradeLabel}</div>
                                        <div style="font-size:11px;color:#9ca3af;margin-top:2px">GRADE</div>
                                    </div>
                                </div>
                                <!-- グレードスケール -->
                                <div style="display:flex;gap:2px;margin-bottom:8px">
                                    ${[
                                      ["D", "#dc2626", 0],
                                      ["C", "#ea580c", 28],
                                      ["B", "#d97706", 43],
                                      ["B+", "#0891b2", 55],
                                      ["A", "#2563eb", 67],
                                      ["A+", "#16a34a", 78],
                                      ["S", "#7c3aed", 88],
                                      ["S+", "#9333ea", 96],
                                    ]
                                      .map(([g, c, min]) => {
                                        const active = escapeHtml(gr) === g;
                                        return `<div style="flex:1;text-align:center;padding:3px 0;border-radius:5px;background:${active ? c + "22" : "transparent"};border:${active ? `1.5px solid ${c}` : "1px solid #e5e7eb"}">
                                            <div style="font-size:9px;font-weight:${active ? "800" : "600"};color:${active ? c : "#9ca3af"}">${g}</div>
                                        </div>`;
                                      })
                                      .join("")}
                                </div>
                                ${nextGrade ? `<div style="font-size:11.5px;color:#6b7280">${t("dashboard.grade_to_go", lang, { name: nextGrade.name, n: nextGrade.need })}</div>` : `<div style="font-size:11.5px;color:#16a34a;font-weight:700">${t("dashboard.top_grade_achieved", lang)}</div>`}
                            </div>
                        </div>
                    </div>

                    <!-- AI分析コメント -->
                    <div style="background:#faf8ff;border:1px solid #ede9fe;border-radius:10px;padding:12px 14px;margin-bottom:16px">
                        <div style="font-size:11px;font-weight:700;color:#7c3aed;margin-bottom:5px"><i class="fa-solid fa-brain" style="margin-right:4px"></i>${t("dashboard.ai_analysis_comment", lang)}</div>
                        <div style="font-size:12.5px;color:var(--c-text);line-height:1.7">${escapeHtmlBr(semi.explanation)}</div>
                    </div>`;
                    })()}

                    <!-- ── 5カテゴリ 詳細ブレークダウン ── -->
                    <div style="font-size:12px;font-weight:700;color:var(--c-muted);margin-bottom:10px;text-transform:uppercase;letter-spacing:.5px">${t("dashboard.category_detail", lang)}</div>

                    ${(() => {
                      const sub = semi.breakdown.sub || {};
                      const raw = semi.raw || {};
                      const categories = [
                        {
                          key: "attendance",
                          label: t("dashboard.cat_attendance", lang),
                          icon: "fa-calendar-check",
                          color: "#2563eb",
                          bg: "#eff6ff",
                          score: semi.breakdown.attendanceScore || 0,
                          max: 28,
                          items: [
                            {
                              label: t("dashboard.sub_punctuality", lang),
                              val: (sub.attendance || {}).punctuality || 0,
                              max: 12,
                              tip: t("dashboard.tip_late_early", lang, {
                                late: raw.lateCount || 0,
                                early: raw.earlyCount || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_stability", lang),
                              val: (sub.attendance || {}).stability || 0,
                              max: 10,
                              tip: t("dashboard.tip_absent", lang, {
                                days: raw.absentCount || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_consistency", lang),
                              val: (sub.attendance || {}).consistency || 0,
                              max: 6,
                              tip: t("dashboard.tip_months", lang, {
                                months: raw.monthCount || 0,
                              }),
                            },
                          ],
                        },
                        {
                          key: "goal",
                          label: t("dashboard.cat_goals", lang),
                          icon: "fa-bullseye",
                          color: "#16a34a",
                          bg: "#f0fdf4",
                          score: semi.breakdown.goalScore || 0,
                          max: 32,
                          items: [
                            {
                              label: t("dashboard.sub_progress", lang),
                              val: (sub.goal || {}).progress || 0,
                              max: 10,
                              tip: t("dashboard.tip_goal_avg", lang, {
                                pct: raw.goalAvg || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_completion", lang),
                              val: (sub.goal || {}).completion || 0,
                              max: 10,
                              tip: t("dashboard.tip_goal_done", lang, {
                                done: raw.goalsCompleted || 0,
                                total: raw.goalsApproved || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_planning", lang),
                              val: (sub.goal || {}).planning || 0,
                              max: 6,
                              tip: t("dashboard.tip_overdue", lang, {
                                n: raw.goalsOverdue || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_difficulty", lang),
                              val: (sub.goal || {}).difficulty || 0,
                              max: 6,
                              tip: t("dashboard.tip_high_level", lang, {
                                n: raw.goalsHighLevel || 0,
                              }),
                            },
                          ],
                        },
                        {
                          key: "quality",
                          label: t("dashboard.cat_quality", lang),
                          icon: "fa-file-lines",
                          color: "#0891b2",
                          bg: "#ecfeff",
                          score:
                            semi.breakdown.qualityScore ||
                            semi.breakdown.payrollScore ||
                            0,
                          max: 16,
                          items: [
                            {
                              label: t("dashboard.sub_punch_accuracy", lang),
                              val:
                                (sub.quality || sub.payroll || {})
                                  .punchAccuracy ||
                                (sub.quality || sub.payroll || {}).accuracy ||
                                0,
                              max: 8,
                              tip: t("dashboard.tip_punch", lang, {
                                n: raw.normalCount || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_daily_report", lang),
                              val:
                                (sub.quality || sub.payroll || {})
                                  .dailyReport ||
                                (sub.quality || sub.payroll || {}).timeliness ||
                                0,
                              max: 8,
                              tip: t("dashboard.tip_report", lang, {
                                n: raw.reportCount || 0,
                                pct: raw.reportRate || 0,
                              }),
                            },
                          ],
                        },
                        {
                          key: "overtime",
                          label: t("dashboard.cat_overtime", lang),
                          icon: "fa-moon",
                          color: "#7c3aed",
                          bg: "#faf5ff",
                          score: semi.breakdown.overtimeScore || 0,
                          max: 12,
                          items: [
                            {
                              label: t("dashboard.sub_ot_control", lang),
                              val: (sub.overtime || {}).control || 0,
                              max: 7,
                              tip: t("dashboard.tip_monthly_ot", lang, {
                                h: raw.monthlyOT || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_work_balance", lang),
                              val: (sub.overtime || {}).balance || 0,
                              max: 5,
                              tip: t("dashboard.tip_ot_variance", lang),
                            },
                          ],
                        },
                        {
                          key: "leave",
                          label: t("dashboard.cat_leave", lang),
                          icon: "fa-umbrella-beach",
                          color: "#d97706",
                          bg: "#fffbeb",
                          score: semi.breakdown.leaveScore || 0,
                          max: 12,
                          items: [
                            {
                              label: t("dashboard.sub_leave_planning", lang),
                              val:
                                (sub.leave || {}).management ||
                                (sub.leave || {}).planning ||
                                0,
                              max: 7,
                              tip: t("dashboard.tip_leave_pending", lang, {
                                n: raw.leavePending || 0,
                              }),
                            },
                            {
                              label: t("dashboard.sub_approval_rate", lang),
                              val:
                                (sub.leave || {}).approvalRate ||
                                (sub.leave || {}).planning ||
                                0,
                              max: 5,
                              tip: t("dashboard.tip_leave_approved", lang, {
                                n: raw.leaveApproved || 0,
                              }),
                            },
                          ],
                        },
                      ];

                      return categories
                        .map((cat) => {
                          const pct = Math.round((cat.score / cat.max) * 100);
                          const barColor =
                            pct >= 80
                              ? "#16a34a"
                              : pct >= 60
                                ? "#2563eb"
                                : pct >= 40
                                  ? "#d97706"
                                  : "#dc2626";
                          const subItems = cat.items
                            .map((item) => {
                              const itemPct = Math.round(
                                (item.val / item.max) * 100,
                              );
                              const iColor =
                                itemPct >= 80
                                  ? "#16a34a"
                                  : itemPct >= 60
                                    ? "#2563eb"
                                    : itemPct >= 40
                                      ? "#d97706"
                                      : "#dc2626";
                              return `<div style="padding:8px 0;border-bottom:1px dashed #f3f4f6">
                                    <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px">
                                        <span style="flex:1;font-size:12px;color:var(--c-text);font-weight:600">${escapeHtml(item.label)}</span>
                                        <span style="font-size:10.5px;color:var(--c-muted);background:#f3f4f6;padding:1px 7px;border-radius:999px">${escapeHtml(item.tip)}</span>
                                        <span style="font-size:13px;font-weight:800;color:${iColor};min-width:46px;text-align:right">${item.val}<span style="font-size:10px;font-weight:500;color:#9ca3af"> / ${item.max}</span></span>
                                    </div>
                                    <div style="height:6px;background:#e5e7eb;border-radius:999px;overflow:hidden">
                                        <div style="height:100%;width:${itemPct}%;background:${iColor};border-radius:999px;transition:width .8s ease"></div>
                                    </div>
                                </div>`;
                            })
                            .join("");

                          return `<div style="border:1.5px solid ${cat.color}33;border-radius:12px;overflow:hidden;margin-bottom:10px">
                                <div style="background:${cat.bg};padding:11px 14px;border-bottom:1.5px solid ${cat.color}22">
                                    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
                                        <div style="display:flex;align-items:center;gap:8px">
                                            <div style="width:30px;height:30px;border-radius:8px;background:white;border:1.5px solid ${cat.color}55;display:flex;align-items:center;justify-content:center;color:${cat.color};font-size:14px">
                                                <i class="fa-solid ${cat.icon}"></i>
                                            </div>
                                            <span style="font-size:13px;font-weight:700;color:${cat.color}">${escapeHtml(cat.label)}</span>
                                        </div>
                                        <div style="text-align:right">
                                            <span style="font-size:22px;font-weight:900;color:${barColor};line-height:1">${cat.score}</span>
                                            <span style="font-size:11px;color:#9ca3af;font-weight:500"> / ${cat.max}点</span>
                                            <div style="font-size:10px;color:${barColor};font-weight:700;margin-top:1px">${pct}%</div>
                                        </div>
                                    </div>
                                    <div style="height:8px;background:#e5e7eb;border-radius:999px;overflow:hidden">
                                        <div style="height:100%;width:${pct}%;background:${barColor};border-radius:999px;transition:width .8s ease"></div>
                                    </div>
                                </div>
                                <div style="padding:4px 14px 6px">${subItems}</div>
                            </div>`;
                        })
                        .join("");
                    })()}

                    <!-- ── 改善アクション ── -->
                    ${
                      semi.actions && semi.actions.length > 0
                        ? `
                    <div style="margin-top:16px">
                        <div style="font-size:12px;font-weight:700;color:var(--c-muted);margin-bottom:10px;text-transform:uppercase;letter-spacing:.5px">
                            <i class="fa-solid fa-list-check" style="margin-right:5px;color:var(--c-primary)"></i>${t("dashboard.action_plan", lang, { n: semi.actions.length })}
                        </div>
                        ${semi.actions
                          .map((action, idx) => {
                            const priStyle =
                              action.priority === "high"
                                ? {
                                    border: "#fecaca",
                                    bg: "#fef2f2",
                                    badge: "#dc2626",
                                    label: t(
                                      "dashboard.action_priority_high",
                                      lang,
                                    ),
                                  }
                                : action.priority === "medium"
                                  ? {
                                      border: "#fde68a",
                                      bg: "#fffbeb",
                                      badge: "#d97706",
                                      label: t(
                                        "dashboard.action_priority_med",
                                        lang,
                                      ),
                                    }
                                  : {
                                      border: "#bfdbfe",
                                      bg: "#eff6ff",
                                      badge: "#2563eb",
                                      label: t(
                                        "dashboard.action_priority_low",
                                        lang,
                                      ),
                                    };
                            return `<div style="border:1px solid ${priStyle.border};border-radius:10px;background:${priStyle.bg};padding:12px 14px;margin-bottom:8px">
                                <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
                                    <div style="width:26px;height:26px;border-radius:7px;background:white;border:1px solid ${priStyle.border};display:flex;align-items:center;justify-content:center;color:${priStyle.badge};font-size:12px;flex-shrink:0">
                                        <i class="fa-solid ${escapeHtml(action.icon)}"></i>
                                    </div>
                                    <span style="font-size:13px;font-weight:700;color:var(--c-text);flex:1">${escapeHtml(action.title)}</span>
                                    <span style="font-size:10px;font-weight:700;background:${priStyle.badge};color:#fff;padding:2px 8px;border-radius:999px;flex-shrink:0">${priStyle.label}</span>
                                </div>
                                <div style="font-size:12px;color:var(--c-muted);margin-bottom:5px">${escapeHtmlBr(action.detail)}</div>
                                <div style="font-size:12px;color:var(--c-text);background:white;border-radius:7px;padding:8px 10px;border:1px solid ${priStyle.border}">
                                    <strong>${t("dashboard.action_howto", lang)}</strong> ${escapeHtmlBr(action.howto)}
                                </div>
                                <div style="font-size:11px;color:${priStyle.badge};font-weight:600;margin-top:6px">
                                    <i class="fa-solid fa-arrow-up" style="font-size:9px"></i> ${escapeHtml(action.impact)}
                                </div>
                            </div>`;
                          })
                          .join("")}
                    </div>`
                        : `
                    <div style="margin-top:16px;padding:14px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;text-align:center">
                        <i class="fa-solid fa-trophy" style="color:#16a34a;font-size:20px;margin-bottom:6px;display:block"></i>
                        <div style="font-size:13px;font-weight:700;color:#15803d">${t("dashboard.action_good", lang)}</div>
                        <div style="font-size:12px;color:#16a34a;margin-top:3px">${t("dashboard.action_good_sub", lang)}</div>
                    </div>`
                    }

                    <!-- ── グレードアップヒント ── -->
                    <div style="margin-top:14px;padding:13px 16px;background:linear-gradient(135deg,#f0f9ff,#faf5ff);border:1.5px solid #c7d2fe;border-radius:12px">
                        <div style="font-size:11px;font-weight:700;color:#7c3aed;margin-bottom:6px"><i class="fa-solid fa-wand-magic-sparkles" style="margin-right:5px"></i>${t("dashboard.next_grade_road", lang)}</div>
                        <div style="font-size:13px;color:#1e40af;font-weight:500">
                        ${
                          semi.score >= 96
                            ? t("dashboard.grade_top_message", lang)
                            : semi.score >= 88
                              ? `${t("dashboard.grade_to_go", lang, { name: "S+", n: 96 - semi.score })}`
                              : semi.score >= 78
                                ? `${t("dashboard.grade_to_go", lang, { name: "S", n: 88 - semi.score })}`
                                : semi.score >= 67
                                  ? `${t("dashboard.grade_to_go", lang, { name: "A+", n: 78 - semi.score })}`
                                  : semi.score >= 55
                                    ? `${t("dashboard.grade_to_go", lang, { name: "A", n: 67 - semi.score })}`
                                    : semi.score >= 43
                                      ? `${t("dashboard.grade_to_go", lang, { name: "B+", n: 55 - semi.score })}`
                                      : semi.score >= 28
                                        ? `${t("dashboard.grade_to_go", lang, { name: "B", n: 43 - semi.score })}`
                                        : `${t("dashboard.grade_to_go", lang, { name: "C", n: 28 - semi.score })}`
                        }
                        </div>
                        <div style="font-size:11.5px;color:#6b7280;margin-top:5px">
                        ${
                          semi.score >= 96
                            ? ""
                            : semi.score >= 75
                              ? t("dashboard.grade_hint_maintain", lang)
                              : semi.score >= 60
                                ? t("dashboard.grade_hint_late", lang)
                                : semi.score >= 45
                                  ? t("dashboard.grade_hint_goal", lang)
                                  : t("dashboard.grade_hint_start", lang)
                        }
                        </div>
                    </div>

                    <!-- ── 自己評価・コミットメント ── -->
                    <div style="margin-top:16px;border:1.5px solid #e0e8ff;border-radius:14px;overflow:visible">
                        <!-- ヘッダー -->
                        <div style="background:linear-gradient(135deg,#eff6ff,#f5f3ff);padding:10px 14px;border-bottom:1px solid #e0e8ff;border-radius:14px 14px 0 0">
                            <div style="display:flex;align-items:center;gap:7px">
                                <i class="fa-solid fa-pen-to-square" style="color:#7c3aed;font-size:13px;flex-shrink:0"></i>
                                <span style="font-size:13px;font-weight:700;color:#1e1b4b;line-height:1.4">${t("dashboard.semi_self_header", lang)}</span>
                            </div>
                            <div style="font-size:10px;color:#9ca3af;margin-top:3px;padding-left:20px">${t("dashboard.semi_self_subheader", lang)}</div>
                        </div>
                        <div style="padding:14px">

                            <!-- カテゴリ別 自己評価（星） -->
                            <div style="font-size:11.5px;font-weight:700;color:#6b7280;margin-bottom:10px;text-transform:uppercase;letter-spacing:.4px">${t("dashboard.self_category_title", lang)}</div>
                            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:14px">
                                ${[
                                  [
                                    "attendance",
                                    t("dashboard.sf_attendance", lang),
                                    "fa-calendar-check",
                                    "#2563eb",
                                  ],
                                  [
                                    "goal",
                                    t("dashboard.sf_goal", lang),
                                    "fa-bullseye",
                                    "#16a34a",
                                  ],
                                  [
                                    "quality",
                                    t("dashboard.sf_quality", lang),
                                    "fa-file-lines",
                                    "#0891b2",
                                  ],
                                  [
                                    "overtime",
                                    t("dashboard.sf_overtime", lang),
                                    "fa-moon",
                                    "#7c3aed",
                                  ],
                                  [
                                    "leave",
                                    t("dashboard.sf_leave", lang),
                                    "fa-umbrella-beach",
                                    "#d97706",
                                  ],
                                ]
                                  .map(
                                    ([key, label, icon, color]) => `
                                <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:8px 8px">
                                    <div style="display:flex;align-items:center;gap:5px;margin-bottom:6px">
                                        <i class="fa-solid ${icon}" style="color:${color};font-size:11px"></i>
                                        <span style="font-size:11px;font-weight:700;color:#374151;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${label}</span>
                                    </div>
                                    <div class="sf-stars" data-key="${key}" style="display:flex;gap:2px">
                                        ${[1, 2, 3, 4, 5].map((n) => `<span class="sf-star" data-val="${n}" style="font-size:19px;cursor:pointer;color:#d1d5db;line-height:1;transition:color .12s">★</span>`).join("")}
                                    </div>
                                </div>`,
                                  )
                                  .join("")}
                                <!-- 5番目の空セル用ダミー（grid調整） -->
                                <div></div>
                            </div>

                            <!-- 次期コミットメント -->
                            <div style="margin-bottom:12px">
                                <label style="display:block;font-size:12px;font-weight:700;color:#374151;margin-bottom:5px">
                                    <i class="fa-solid fa-rocket" style="color:#7c3aed;margin-right:4px"></i>${t("dashboard.self_commitment_label", lang)}
                                </label>
                                <textarea id="sfCommitment" placeholder="${t("dashboard.self_commitment_ph", lang)}" style="width:100%;min-height:68px;border:1px solid #e5e7eb;border-radius:8px;padding:9px 11px;font-size:12.5px;resize:vertical;font-family:inherit;color:#111827;background:#fff;outline:none" onfocus="this.style.borderColor='#7c3aed';this.style.boxShadow='0 0 0 3px rgba(124,58,237,.1)'" onblur="this.style.borderColor='#e5e7eb';this.style.boxShadow='none'" maxlength="500"></textarea>
                                <div style="text-align:right;font-size:10px;color:#9ca3af;margin-top:2px">${t("dashboard.self_max_chars", lang)}</div>
                            </div>

                            <!-- 上司へのアピール -->
                            <div style="margin-bottom:14px">
                                <label style="display:block;font-size:12px;font-weight:700;color:#374151;margin-bottom:5px">
                                    <i class="fa-solid fa-bullhorn" style="color:#2563eb;margin-right:4px"></i>${t("dashboard.self_appeal_label", lang)} <span style="font-size:10px;font-weight:400;color:#9ca3af">${t("dashboard.self_optional", lang)}</span>
                                </label>
                                <textarea id="sfAppeal" placeholder="${t("dashboard.self_appeal_ph", lang)}" style="width:100%;min-height:60px;border:1px solid #e5e7eb;border-radius:8px;padding:9px 11px;font-size:12.5px;resize:vertical;font-family:inherit;color:#111827;background:#fff;outline:none" onfocus="this.style.borderColor='#2563eb';this.style.boxShadow='0 0 0 3px rgba(37,99,235,.1)'" onblur="this.style.borderColor='#e5e7eb';this.style.boxShadow='none'" maxlength="500"></textarea>
                            </div>

                            <div style="display:flex;flex-direction:column;gap:8px">
                                <div style="font-size:11px;color:#9ca3af"><i class="fa-solid fa-shield-halved" style="margin-right:3px"></i>${t("dashboard.self_privacy", lang)}</div>
                                <button type="button" id="sfSubmit" style="background:linear-gradient(135deg,#7c3aed,#2563eb);color:#fff;border:none;padding:10px 0;border-radius:8px;font-size:13px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;width:100%;transition:opacity .15s" onmouseover="this.style.opacity='.88'" onmouseout="this.style.opacity='1'">
                                    <i class="fa-solid fa-paper-plane"></i> ${t("dashboard.self_submit", lang)}
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- 過去の自己評価履歴 -->
                    ${
                      feedbackHistory.length
                        ? `
                    <div style="margin-top:14px">
                        <div style="font-size:12px;font-weight:700;color:var(--c-muted);margin-bottom:8px"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px"></i>${t("dashboard.self_history_title", lang)}</div>
                        ${feedbackHistory
                          .slice(0, 3)
                          .map((f) => {
                            const ratings = f.selfRatings || {};
                            const catKeys = [
                              "attendance",
                              "goal",
                              "quality",
                              "overtime",
                              "leave",
                            ];
                            const catLabels = [
                              t("dashboard.sf_attendance", lang),
                              t("dashboard.sf_goal", lang),
                              t("dashboard.sf_quality", lang),
                              t("dashboard.sf_overtime", lang),
                              t("dashboard.sf_leave", lang),
                            ];
                            const avgRating = catKeys.filter((k) => ratings[k])
                              .length
                              ? Math.round(
                                  (catKeys.reduce(
                                    (s, k) => s + (ratings[k] || 0),
                                    0,
                                  ) /
                                    catKeys.filter((k) => ratings[k]).length) *
                                    10,
                                ) / 10
                              : null;
                            return `
                        <div style="padding:11px 13px;border-radius:10px;background:#f8faff;border:1px solid #e0e8ff;margin-bottom:8px">
                            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
                                <div style="font-size:12px;font-weight:700;color:#1e40af">Grade ${escapeHtml(f.predictedGrade || "")} &nbsp;<span style="color:#6b7280;font-weight:400">/ ${f.predictedScore || 0}点</span></div>
                                <div style="font-size:11px;color:#9ca3af">${moment(f.createdAt).format("YYYY/MM/DD")}</div>
                            </div>
                            ${
                              avgRating !== null
                                ? `
                            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">
                                ${catKeys
                                  .map((k, i) =>
                                    ratings[k]
                                      ? `
                                <div style="font-size:10px;background:#eff6ff;color:#2563eb;padding:2px 8px;border-radius:999px;font-weight:600">
                                    ${catLabels[i]} ${"★".repeat(ratings[k])}${"☆".repeat(5 - ratings[k])}
                                </div>`
                                      : "",
                                  )
                                  .join("")}
                            </div>`
                                : ""
                            }
                            ${f.commitment ? `<div style="font-size:11.5px;color:#374151;background:white;border-radius:6px;padding:6px 9px;border:1px solid #e5e7eb;margin-bottom:5px"><i class="fa-solid fa-rocket" style="color:#7c3aed;font-size:9px;margin-right:4px"></i>${escapeHtml(f.commitment)}</div>` : ""}
                            ${f.appeal ? `<div style="font-size:11.5px;color:#374151;background:white;border-radius:6px;padding:6px 9px;border:1px solid #bfdbfe"><i class="fa-solid fa-bullhorn" style="color:#2563eb;font-size:9px;margin-right:4px"></i>${escapeHtml(f.appeal)}</div>` : ""}
                        </div>`;
                          })
                          .join("")}
                    </div>`
                        : ""
                    }
                </div>
            </div>

        </main><!-- /main -->

        <!-- ── Right sidebar ── -->
        <aside style="display:flex;flex-direction:column;gap:20px;">

            <!-- Activity Feed -->
            <div class="card">
                <div class="card-head">
                    <h3><i class="fa-solid fa-bell" style="color:var(--c-primary);margin-right:7px"></i>${t("dashboard.section_activity", lang)}</h3>
                    <span style="font-size:11px;color:var(--c-muted)">${activityTotal} ${t("dashboard.activity_count", lang)}</span>
                </div>
                <div class="activity-feed">
                    ${pagedNotifications
                      .map((n, i) => {
                        const dots = [
                          "#2563eb",
                          "#16a34a",
                          "#d97706",
                          "#7c3aed",
                          "#dc2626",
                        ];
                        return `<div class="activity-item">
                            <div class="activity-dot" style="background:${dots[i % dots.length]}"></div>
                            <div>
                                <div class="act-title">${escapeHtml(n.message)}</div>
                                <div class="act-date">${escapeHtml(n.date)}</div>
                            </div>
                        </div>`;
                      })
                      .join("")}
                </div>
                <div class="pager">
                    <span>${activityPage} / ${activityPages} ${t("dashboard.activity_page", lang)}</span>
                    ${activityPage > 1 ? `<a href="/dashboard?activityPage=${activityPage - 1}">${t("dashboard.activity_prev", lang)}</a>` : ""}
                    ${activityPage < activityPages ? `<a href="/dashboard?activityPage=${activityPage + 1}">${t("dashboard.activity_next", lang)}</a>` : ""}
                </div>
            </div>

            <!-- Board Posts -->
            <div class="card">
                <div class="card-head">
                    <h3><i class="fa-solid fa-newspaper" style="color:var(--c-primary);margin-right:7px"></i>${t("nav.board", lang)}</h3>
                    <a href="/board" class="see-all">${t("dashboard.see_all", lang)}</a>
                </div>
                <div class="card-body" style="padding-top:8px;padding-bottom:8px">
                    ${
                      recentPosts.length
                        ? recentPosts
                            .map((p) => {
                              const initial = (p.author || p.title || "?")
                                .charAt(0)
                                .toUpperCase();
                              return `<a href="/board/${p._id}" style="text-decoration:none;display:block">
                            <div class="post-item">
                                <div class="post-avatar">${escapeHtml(initial)}</div>
                                <div style="min-width:0;flex:1">
                                    <div class="post-title">${escapeHtml(p.title || t("dashboard.board_no_title", lang))}</div>
                                    <div class="post-meta">${p.author ? escapeHtml(p.author) + " &nbsp;•&nbsp; " : ""}${moment(p.createdAt).format("MM/DD")}</div>
                                </div>
                            </div>
                        </a>`;
                            })
                            .join("")
                        : `<div style="color:var(--c-muted);font-size:13px;padding:8px 0">${t("dashboard.board_empty", lang)}</div>`
                    }
                </div>
                <div style="padding:10px 20px;border-top:1px solid var(--c-border)">
                    <a href="/board/new" style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--c-primary);text-decoration:none">
                        <i class="fa-solid fa-plus"></i> ${t("dashboard.board_new", lang)}
                    </a>
                </div>
            </div>

            <!-- Summary Stats -->
            <div class="card">
                <div class="card-head"><h3><i class="fa-solid fa-chart-pie" style="color:var(--c-purple);margin-right:7px"></i>${t("dashboard.summary_title", lang)}</h3></div>
                <div class="card-body" style="padding-top:6px;padding-bottom:6px">

                    <div class="sum-row">
                        <div class="sum-icon" style="background:var(--c-primary-light);color:var(--c-primary)"><i class="fa-solid fa-calendar-days"></i></div>
                        <div class="sum-text">
                            <div class="sum-label">${t("dashboard.sum_attendance", lang)}</div>
                            <div class="sum-val">${t("dashboard.sum_att_val", lang, { days: attendanceSummary.workDays, ot: attendanceSummary.overtime })}</div>
                            <div class="sum-sub">${t("dashboard.sum_att_sub", lang, { late: attendanceSummary.late, early: attendanceSummary.earlyLeave, absent: absentCount })}</div>
                        </div>
                    </div>

                    <div class="sum-row">
                        <div class="sum-icon" style="background:var(--c-success-light);color:var(--c-success)"><i class="fa-solid fa-bullseye"></i></div>
                        <div class="sum-text">
                            <div class="sum-label">${t("dashboard.sum_goals", lang)}</div>
                            <div class="sum-val">${goalSummary.personal != null ? t("dashboard.sum_goals_achieved", lang, { pct: goalSummary.personal }) : t("dashboard.sum_goals_none", lang)}</div>
                            <div class="sum-sub">${t("dashboard.sum_goals_sub", lang, { done: goalsCompleted, ongoing: goalsInProgress, overdue: goalsOverdue })}</div>
                        </div>
                    </div>

                    <div class="sum-row">
                        <div class="sum-icon" style="background:var(--c-warn-light);color:var(--c-warn)"><i class="fa-solid fa-umbrella-beach"></i></div>
                        <div class="sum-text">
                            <div class="sum-label">${t("dashboard.sum_leave", lang)}</div>
                            <div class="sum-val">${t("dashboard.sum_leave_val", lang, { pending: leaveSummary.pending })}</div>
                            <div class="sum-sub">${t("dashboard.sum_leave_sub", lang, { approved: leaveApprovedCount, upcoming: leaveSummary.upcoming, rejected: leaveRejectedCount })}</div>
                        </div>
                    </div>

                    <div class="sum-row">
                        <div class="sum-icon" style="background:var(--c-success-light);color:var(--c-success)"><i class="fa-solid fa-yen-sign"></i></div>
                        <div class="sum-text">
                            <div class="sum-label">${t("dashboard.sum_payroll", lang)}</div>
                            <div class="sum-val">${t("dashboard.sum_payroll_val", lang, { pending: payrollSummary.pending })}</div>
                            <div class="sum-sub">${t("dashboard.sum_payroll_sub", lang, { total: Math.round(unpaidTotalNet).toLocaleString() })}</div>
                        </div>
                    </div>

                </div>
            </div>

            <!-- Donut charts row -->
            <div class="card">
                <div class="card-head"><h3><i class="fa-solid fa-circle-half-stroke" style="color:var(--c-primary);margin-right:7px"></i>${t("dashboard.chart_title", lang)}</h3></div>
                <div class="card-body" style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    <div style="text-align:center">
                        <canvas id="goalsDonut" width="110" height="110"></canvas>
                        <div style="font-size:11px;color:var(--c-muted);margin-top:4px">${t("dashboard.chart_goals", lang)}</div>
                    </div>
                    <div style="text-align:center">
                        <canvas id="leaveDonut" width="110" height="110"></canvas>
                        <div style="font-size:11px;color:var(--c-muted);margin-top:4px">${t("dashboard.chart_leave", lang)}</div>
                    </div>
                </div>
            </div>

            <!-- Admin Block -->
            ${
              req.session.isAdmin
                ? `
            <div class="admin-block">
                <div class="admin-block-head">
                    <i class="fa-solid fa-shield-halved" style="color:#dc2626"></i>
                    <span>${t("dashboard.admin_block_title", lang)}</span>
                </div>
                <div class="admin-qa-grid">
                    <a href="/admin/leave-requests" class="admin-qa-btn"><i class="fa-solid fa-file-circle-check"></i> ${t("dashboard.admin_leave_approval", lang)}</a>
                    <a href="/admin/leave-balance" class="admin-qa-btn"><i class="fa-solid fa-piggy-bank"></i> ${t("dashboard.admin_leave_alloc", lang)}</a>
                    <a href="/hr/payroll/admin" class="admin-qa-btn"><i class="fa-solid fa-money-check-dollar"></i> ${t("dashboard.admin_payroll_mgmt", lang)}</a>
                    <a href="/hr/add" class="admin-qa-btn"><i class="fa-solid fa-user-plus"></i> ${t("dashboard.admin_add_emp", lang)}</a>
                </div>
            </div>`
                : ""
            }

        </aside>
        </div><!-- /db-body -->
        </div><!-- /db-wrap -->

        <script>
        // ── AI最適化ホーム: 折りたたみ（Chart.js等の後続エラーに影響されないよう最優先で実行・バインド） ──
        const _aiCollapseLabel = ${JSON.stringify(t("dashboard.ai_home_collapse", lang))};
        const _aiExpandLabel   = ${JSON.stringify(t("dashboard.ai_home_expand", lang))};
        function setAiSectionCollapsed(collapsed) {
            const body  = document.getElementById('aiHomeSectionBody');
            const icon  = document.getElementById('aiToggleIcon');
            const label = document.getElementById('aiToggleLabel');
            if (!body) return;
            body.style.display = collapsed ? 'none' : '';
            if (icon)  icon.className = collapsed ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up';
            if (label) label.textContent = collapsed ? _aiExpandLabel : _aiCollapseLabel;
            if (collapsed) localStorage.setItem('aiSectionCollapsed', '1');
            else localStorage.removeItem('aiSectionCollapsed');
        }
        function toggleAiSection() {
            const body = document.getElementById('aiHomeSectionBody');
            if (!body) return;
            setAiSectionCollapsed(body.style.display !== 'none');
        }
        (function(){
            const btn = document.getElementById('aiToggleBtn');
            if (btn) btn.addEventListener('click', toggleAiSection);
            // 前回の折りたたみ状態を復元
            if (localStorage.getItem('aiSectionCollapsed') === '1') {
                setAiSectionCollapsed(true);
            }
        })();

        // ── Live clock ──
        (function(){
            try {
            const el = document.getElementById('liveClk');
            if(!el) return;
            const fmt = new Intl.DateTimeFormat('ja-JP',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'Asia/Tokyo'});
            const tick = ()=>{ el.textContent = fmt.format(new Date()); };
            tick(); setInterval(tick, 1000);
            } catch(e) { console.error('liveClock error', e); }
        })();

        // ── Overtime sparkline ──
        (function(){
            try {
            if (typeof Chart === 'undefined') return;
            const ctx = document.getElementById('overtimeSparkline');
            if(!ctx) return;
            const data = ${JSON.stringify(attendanceTrend.map((t) => t.count))};
            const labels = ${JSON.stringify(attendanceTrend.map((t) => t.label))};
            new Chart(ctx,{
                type:'line',
                data:{ labels, datasets:[{ data, borderColor:'#475569', backgroundColor:'rgba(71,85,105,.08)', fill:true, tension:.3, pointRadius:0, borderWidth:1.5 }] },
                options:{ responsive:true, plugins:{legend:{display:false},tooltip:{enabled:false}}, scales:{x:{display:false},y:{display:false}} }
            });
            } catch(e) { console.error('sparkline error', e); }
        })();

        // ── Attendance trend chart ──
        (function(){
            try {
            if (typeof Chart === 'undefined') return;
            const ctx = document.getElementById('trendChart');
            if(!ctx) return;
            const labels = ${JSON.stringify(attendanceTrend.map((t) => t.label))};
            const data   = ${JSON.stringify(attendanceTrend.map((t) => t.count))};
            new Chart(ctx,{
                type:'bar',
                data:{ labels, datasets:[{
                    label:'${t("dashboard.chart_days", lang)}', data,
                    backgroundColor:'rgba(37,99,235,.12)',
                    borderColor:'#2563eb', borderWidth:2, borderRadius:6
                }] },
                options:{
                    responsive:true,
                    plugins:{ legend:{display:false}, tooltip:{ callbacks:{ label:function(c){ return c.raw+'${t("dashboard.chart_day_unit", lang)}'; } } } },
                    scales:{ y:{ beginAtZero:true, grid:{color:'#f0f0f0'}, ticks:{color:'#9ca3af',font:{size:11}} }, x:{ticks:{color:'#9ca3af',font:{size:11}},grid:{display:false}} }
                }
            });
            } catch(e) { console.error('trend chart error', e); }
        })();

        // ── Goals donut ──
        (function(){
            try {
            if (typeof Chart === 'undefined') return;
            const ctx = document.getElementById('goalsDonut');
            if(!ctx) return;
            new Chart(ctx,{
                type:'doughnut',
                data:{
                    labels:['${t("dashboard.chart_goals_done", lang)}','${t("dashboard.chart_goals_ongoing", lang)}','${t("dashboard.chart_goals_overdue", lang)}'],
                    datasets:[{ data:[${goalsCompleted},${goalsInProgress},${goalsOverdue}], backgroundColor:['#16a34a','#2563eb','#d97706'], borderWidth:0, hoverOffset:4 }]
                },
                options:{ cutout:'70%', plugins:{ legend:{display:false} }, responsive:false }
            });
            } catch(e) { console.error('goals donut error', e); }
        })();

        // ── Leave donut ──
        (function(){
            try {
            if (typeof Chart === 'undefined') return;
            const ctx = document.getElementById('leaveDonut');
            if(!ctx) return;
            new Chart(ctx,{
                type:'doughnut',
                data:{
                    labels:['${t("dashboard.chart_leave_approved", lang)}','${t("dashboard.chart_leave_pending", lang)}','${t("dashboard.chart_leave_rejected", lang)}'],
                    datasets:[{ data:[${leaveApprovedCount},${leaveSummary.pending},${leaveRejectedCount}], backgroundColor:['#16a34a','#d97706','#dc2626'], borderWidth:0, hoverOffset:4 }]
                },
                options:{ cutout:'70%', plugins:{ legend:{display:false} }, responsive:false }
            });
            } catch(e) { console.error('leave donut error', e); }
        })();

        // ── Semi-annual self-assessment submit ──
        (function(){
            try {
            // 星評価インタラクション
            document.querySelectorAll('.sf-stars').forEach(container => {
                const stars = container.querySelectorAll('.sf-star');
                let selected = 0;
                const paint = (val) => stars.forEach(s => {
                    s.style.color = parseInt(s.dataset.val) <= val ? '#f59e0b' : '#d1d5db';
                });
                stars.forEach(s => {
                    s.addEventListener('mouseenter', () => paint(parseInt(s.dataset.val)));
                    s.addEventListener('mouseleave', () => paint(selected));
                    s.addEventListener('click', () => {
                        selected = parseInt(s.dataset.val);
                        container.dataset.selected = selected;
                        paint(selected);
                    });
                });
            });

            const btn = document.getElementById('sfSubmit');
            if(!btn) return;
            btn.addEventListener('click', async ()=>{
                const selfRatings = {};
                document.querySelectorAll('.sf-stars').forEach(c => {
                    if(c.dataset.selected) selfRatings[c.dataset.key] = parseInt(c.dataset.selected);
                });
                const commitment = (document.getElementById('sfCommitment')||{}).value || '';
                const appeal     = (document.getElementById('sfAppeal')||{}).value || '';
                if(!Object.keys(selfRatings).length && !commitment.trim()) {
                    alert('${t("dashboard.alert_submit_required", lang)}');
                    return;
                }
                btn.disabled = true;
                btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> ...';
                try {
                    const r = await fetch('/feedback/semi',{
                        method:'POST',
                        headers:{'Content-Type':'application/json'},
                        body: JSON.stringify({
                            predictedGrade:'${escapeHtml(semi.grade)}',
                            predictedScore:${semi.score},
                            selfRatings, commitment, appeal
                        })
                    });
                    const j = await r.json();
                    if(j.ok){
                        btn.innerHTML = '<i class="fa-solid fa-check"></i> ${t("dashboard.action_shared_with_admin", lang)}';
                        btn.style.background = 'linear-gradient(135deg,#16a34a,#15803d)';
                    } else {
                        btn.disabled = false;
                        btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> ${t("dashboard.self_submit", lang)}';
                        alert('${t("dashboard.alert_send_failed", lang)}');
                    }
                } catch(e){
                    btn.disabled = false;
                    btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> ${t("dashboard.self_submit", lang)}';
                    alert('${t("dashboard.alert_send_error", lang)}');
                }
            });
            } catch(e) { console.error('semi feedback init error', e); }
        })();

        // ── Soft enterprise gradient orbs background ──
        (function(){
            try {
            const canvas = document.getElementById('db-bg-canvas');
            if(!canvas) return;
            const ctx = canvas.getContext('2d');
            let W, H;

            const orbs = [
                { x:0.15, y:0.15, r:0.45, c:'147,197,253', a:0.38, vx:0.00042, vy:0.00028 },
                { x:0.80, y:0.20, r:0.38, c:'196,181,253', a:0.33, vx:-0.00035, vy:0.00038 },
                { x:0.50, y:0.80, r:0.46, c:'125,211,252', a:0.30, vx:0.00030, vy:-0.00040 },
                { x:0.88, y:0.72, r:0.34, c:'134,239,172', a:0.28, vx:-0.00038, vy:-0.00028 },
                { x:0.38, y:0.42, r:0.32, c:'249,168,212', a:0.25, vx:0.00028, vy:0.00048 },
            ];

            function resize(){
                W = canvas.width  = window.innerWidth;
                H = canvas.height = window.innerHeight;
            }

            function draw(){
                ctx.clearRect(0, 0, W, H);
                for(const o of orbs){
                    o.x += o.vx;
                    o.y += o.vy;
                    if(o.x < -0.2 || o.x > 1.2) o.vx *= -1;
                    if(o.y < -0.2 || o.y > 1.2) o.vy *= -1;
                    const gx = o.x * W, gy = o.y * H, gr = o.r * Math.max(W, H);
                    const g = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
                    g.addColorStop(0,   'rgba('+o.c+','+o.a+')');
                    g.addColorStop(0.4, 'rgba('+o.c+','+(o.a*0.3)+')');
                    g.addColorStop(1,   'rgba('+o.c+',0)');
                    ctx.fillStyle = g;
                    ctx.fillRect(0, 0, W, H);
                }
                requestAnimationFrame(draw);
            }

            window.addEventListener('resize', resize);
            resize();
            draw();
            } catch(e) { console.error('bg canvas error', e); }
        })();

        // ── AI最適化ホーム: 行動ログ送信 ────────────────────────────────────
        function logBehavior(action, feature, target) {
            try {
                fetch('/api/behavior-log', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action, feature, target: target || window.location.pathname }),
                }).catch(() => {});
            } catch(e) {}
        }

        // ページ訪問ログ（ダッシュボード）
        logBehavior('page_visit', 'dashboard', '/dashboard');

        // ── AI通知 ──────────────────────────────────────────────────────────
        (function loadAINotifications() {
            const area = document.getElementById('aiNotifArea');
            if (!area) return;

            // 当日の非表示済みIDをlocalStorageから取得
            const today = new Date().toISOString().slice(0, 10);
            const storageKey = 'aiNotifDismissed_' + today;
            let dismissed = [];
            try { dismissed = JSON.parse(localStorage.getItem(storageKey) || '[]'); } catch(e) {}

            fetch('/api/ai-notifications')
                .then(r => r.json())
                .then(({ notifications }) => {
                    if (!notifications || !notifications.length) return;
                    notifications
                        .filter(n => !dismissed.includes(n.id))
                        .forEach(n => {
                            const card = document.createElement('div');
                            card.className = 'ai-notif-card';
                            card.id = 'aiNotif-' + n.id;
                            card.style.cssText = 'background:' + n.bg + ';border-color:' + n.border + ';';
                            card.innerHTML =
                                '<div class="ai-notif-icon" style="background:' + n.color + '20;color:' + n.color + '">' +
                                    '<i class="fa-solid ' + n.icon + '"></i>' +
                                '</div>' +
                                '<div class="ai-notif-body">' +
                                    '<div class="ai-notif-msg">' + n.message + '</div>' +
                                    '<div class="ai-notif-sub">' + n.sub + '</div>' +
                                '</div>' +
                                '<a href="' + n.action + '" class="ai-notif-action" style="background:' + n.color + '">' + n.actionLabel + '</a>' +
                                '<button class="ai-notif-dismiss" onclick="dismissAINotif(\'' + n.id + '\')" title="\u975e\u8868\u793a">\u00d7</button>';
                            area.appendChild(card);
                        });
                })
                .catch(() => {});
        })();

        function dismissAINotif(id) {
            document.getElementById('aiNotif-' + id)?.remove();
            const today = new Date().toISOString().slice(0, 10);
            const storageKey = 'aiNotifDismissed_' + today;
            let dismissed = [];
            try { dismissed = JSON.parse(localStorage.getItem(storageKey) || '[]'); } catch(e) {}
            if (!dismissed.includes(id)) dismissed.push(id);
            try { localStorage.setItem(storageKey, JSON.stringify(dismissed)); } catch(e) {}
        }

        // クイックアクションボタンへのクリックログ追跡
        document.querySelectorAll('.qa-btn[data-feature]').forEach(btn => {
            btn.addEventListener('click', () => {
                const f = btn.getAttribute('data-feature');
                if (f) logBehavior('feature_use', f, btn.href || '');
            });
        });

        // ── AI最適化ホーム: AIおすすめ非表示 ───────────────────────────────
        function dismissSuggestion(id) {
            document.getElementById('suggest-' + id)?.remove();
            fetch('/api/ui-preference/dismiss', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ suggestionId: id }),
            }).catch(() => {});
        }
        </script>
    `,
    );
  } catch (error) {
    console.error(error);
    res.status(500).send("サーバーエラー");
  }
});

// フィードバックを保存する API
router.post("/feedback/semi", requireLogin, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    const employee = await Employee.findOne({ userId: user._id });
    const { predictedGrade, predictedScore, selfRatings, commitment, appeal } =
      req.body;
    const fb = new SemiAnnualFeedback({
      userId: user._id,
      employeeId: employee ? employee._id : null,
      predictedGrade,
      predictedScore,
      selfRatings: selfRatings || {},
      commitment: commitment || "",
      appeal: appeal || "",
    });
    await fb.save();
    return res.json({ ok: true });
  } catch (err) {
    console.error("feedback save error", err);
    return res.status(500).json({ ok: false, error: "save_failed" });
  }
});

// リンク集（入社前テストページへのボタンを追加）
router.get("/links", requireLogin, (req, res) => {
  renderPage(
    req,
    res,
    "リンク集",
    "社内リンク集",
    `
        <div class="card-enterprise">
            <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start">
                <div style="flex:1;min-width:260px">
                    <h5 style="margin:0 0 8px 0">社内・関連リンク</h5>
                    <p style="color:var(--muted);margin:0 0 12px 0">よく使うポータル、教育コンテンツ、面談用の入社前テストへアクセスできます。</p>

                    <style>
                        /* links grid: two columns by default, 1 column on narrow screens */
                        .links-grid .btn>div{min-width:0;overflow-wrap:break-word}
                        @media (max-width:560px){
                            .links-grid{ grid-template-columns: 1fr !important; }
                            .links-grid .btn{padding:12px;gap:8px}
                            .links-grid .btn>div>div:first-child{font-size:15px !important}
                        }
                    </style>
                    <div class="links-grid" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px">
                        <a class="btn" href="https://dxpro-sol.com" target="_blank" rel="noopener" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #e6eefc;background:#fff;color:#0b2540;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-building" style="color:#0b5fff;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">DXPRO SOLUTIONS ポータル</div><div style="color:var(--muted);font-size:14px;margin-top:4px">社内ポータル・通知</div></div>
                        </a>

                        <a class="btn" href="https://2024073118010411766192.onamaeweb.jp/" target="_blank" rel="noopener" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #fde68a;background:#fff;color:#92400e;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-link" style="color:#f59e0b;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">業務サポートAI（IT-IS）</div><div style="color:var(--muted);font-size:14px;margin-top:4px">自社AI検索パッケージ</div></div>
                        </a>

                        <a class="btn" href="https://webmail1022.onamae.ne.jp/" target="_blank" rel="noopener" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #e6eefc;background:#fff;color:#0b2540;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-envelope" style="color:#0b5fff;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">Webメール（ONAMAE）</div><div style="color:var(--muted);font-size:14px;margin-top:4px">社内メールのログイン</div></div>
                        </a>

                        <a class="btn" href="https://dxpro-recruit-c76b3f4df6d9.herokuapp.com/login.html" target="_blank" rel="noopener" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #e6eefc;background:#fff;color:#0b2540;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-user-tie" style="color:#16a34a;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">採用ポータル (Heroku)</div><div style="color:var(--muted);font-size:14px;margin-top:4px">候補者管理ログイン</div></div>
                        </a>

                        <a class="btn" href="https://dxpro-edu.web.app/" target="_blank" rel="noopener" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #e6eefc;background:#fff;color:#0b2540;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-graduation-cap" style="color:#16a34a;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">教育コンテンツ</div><div style="color:var(--muted);font-size:14px;margin-top:4px">技術学習・コース</div></div>
                        </a>

                        <a class="btn" href="/board" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #e6eefc;background:#fff;color:#0b2540;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-comments" style="color:#f59e0b;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">社内掲示板</div><div style="color:var(--muted);font-size:14px;margin-top:4px">お知らせ・コミュニケーション</div></div>
                        </a>

                        <a class="btn" href="/hr" style="display:flex;gap:14px;align-items:center;justify-content:flex-start;border:1px solid #e6eefc;background:#fff;color:#0b2540;padding:18px;border-radius:12px">
                            <i class="fa-solid fa-users" style="color:#0b5fff;width:36px;font-size:26px;text-align:center"></i>
                            <div style="text-align:left"><div style="font-weight:800;font-size:18px">人事管理</div><div style="color:var(--muted);font-size:14px;margin-top:4px">人事データと手続き</div></div>
                        </a>
                    </div>
                </div>

                <div style="flex:1;min-width:260px">
                    <h5 style="margin:0 0 8px 0">入社前テスト（面談向け）</h5>
                    <p style="color:var(--muted);margin:0 0 12px 0">各言語ごとに面談想定の質問＋長めのスクリプト問題を用意しています。選択して詳細へ移動してください。</p>

                    <div style="display:flex;flex-wrap:wrap;gap:8px">
                        <a class="btn" href="/pretest/java" style="background:#0b5fff;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">Java</a>
                        <a class="btn" href="/pretest/javascript" style="background:#1a73e8;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">JavaScript</a>
                        <a class="btn" href="/pretest/python" style="background:#16a34a;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">Python</a>
                        <a class="btn" href="/pretest/php" style="background:#6b7280;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">PHP</a>
                        <a class="btn" href="/pretest/csharp" style="background:#0ea5e9;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">C#</a>
                        <a class="btn" href="/pretest/android" style="background:#7c3aed;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">Android</a>
                        <a class="btn" href="/pretest/swift" style="background:#ef4444;color:#fff;border-radius:999px;padding:8px 12px;font-weight:700">Swift</a>
                    </div>

                    <div style="margin-top:12px;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
                        <a class="btn btn-primary" href="/pretest">共通テストを実施</a>
                        <a class="btn" href="/pretest/answers" style="background:#f3f4f6;color:#0b2540;border-radius:999px;padding:8px 12px;font-weight:700">模範解答（共通）</a>
                    </div>
                </div>
            </div>
        </div>
    `,
  );
});

// 共通テスト（Q1-Q40） 模範解答ページ
router.get("/debug/pretests", requireLogin, isAdmin, async (req, res) => {
  try {
    const items = await PretestSubmission.find()
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    return res.json({ ok: true, count: items.length, items });
  } catch (err) {
    console.error("debug pretests error", err);
    return res.status(500).json({ ok: false, error: "debug_failed" });
  }
});
// デバッグ: 自分が送信した（または任意のメールで絞った）入社前テストをJSONで返す（ログインユーザー用）
router.get("/debug/my-pretests", requireLogin, async (req, res) => {
  try {
    const email = req.query.email || null;
    const q = {};
    if (email) q.email = email;
    const items = await PretestSubmission.find(q)
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    return res.json({ ok: true, count: items.length, items });
  } catch (err) {
    console.error("debug my-pretests error", err);
    return res.status(500).json({ ok: false, error: "debug_failed" });
  }
});

module.exports = router;
