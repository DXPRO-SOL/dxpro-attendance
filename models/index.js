const mongoose = require("mongoose");

// ユーザースキーマ
const UserSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  isAdmin: { type: Boolean, default: false },
  // メールアドレス認証
  email: { type: String, default: "" }, // ユーザーのメールアドレス
  emailVerified: { type: Boolean, default: false }, // 認証済みフラグ
  emailVerificationCode: { type: String, default: "" }, // 認証コード
  emailVerificationExpires: { type: Date, default: null }, // 認証コード有効期限
  emailVerifiedAt: { type: Date, default: null }, // 認証完了日時
  // ログイン2段階認証（2FA）
  twoFactorCode: { type: String, default: "" }, // ログイン時のワンタイムコード
  twoFactorExpires: { type: Date, default: null }, // コード有効期限
  twoFactorAttempts: { type: Number, default: 0 }, // コード入力失敗回数
  twoFactorExempt: { type: Boolean, default: false }, // trueの場合、2FAを常にスキップする
  trustedDevices: {
    type: [
      {
        tokenHash: { type: String, required: true }, // デバイストークンのハッシュ値
        label: { type: String, default: "" }, // ブラウザ/OS情報
        createdAt: { type: Date, default: Date.now },
        lastUsedAt: { type: Date, default: Date.now },
      },
    ],
    default: [],
  },

  // Issue #19: 中間ロール拡張
  // 'admin' | 'manager' | 'team_leader' | 'employee'
  role: {
    type: String,
    enum: ["admin", "manager", "team_leader", "employee", "test_user"],
    default: "employee",
  },
  // true の場合、管理画面の閲覧は通常通り可能だが、
  // 既存データを誤って変更できないよう書き込み系操作を一律で拒否する
  // （テスト用管理者アカウント向け）
  readOnlyAdmin: { type: Boolean, default: false },
  // チャットステータス
  chatStatus: {
    type: String,
    enum: ["online", "offline", "break"],
    default: "offline",
  },
  lastSeenAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now },
  // 多言語対応: ユーザー優先言語 (ja / en / vi / ko / zh)
  preferredLang: {
    type: String,
    enum: ["ja", "en", "vi", "ko", "zh"],
    default: "ja",
  },
});

// グループチャットルームスキーマ
const ChatRoomSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    description: { type: String, default: "" },
    icon: { type: String, default: "💬" },
    members: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    admins: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    lastMessageAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);
ChatRoomSchema.index({ members: 1, lastMessageAt: -1 });

// チャットメッセージスキーマ（全面拡張版）
const ChatMessageSchema = new mongoose.Schema(
  {
    fromUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    toUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    }, // DM
    roomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ChatRoom",
      default: null,
    }, // グループ
    content: { type: String, default: "" },
    // @メンション対象ユーザー
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // ファイル添付
    attachments: [
      {
        name: { type: String },
        url: { type: String },
        mimeType: { type: String },
        size: { type: Number },
        duration: { type: Number },
      },
    ],
    // 既読（DM用）
    read: { type: Boolean, default: false },
    readAt: { type: Date },
    // 既読（グループ用）
    readBy: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        readAt: { type: Date },
      },
    ],
    // リプライ
    replyTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ChatMessage",
      default: null,
    },
    replyPreview: { type: String, default: null },
    // リアクション
    reactions: [
      {
        emoji: { type: String },
        userIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      },
    ],
    // スタンプリアクション
    stampReactions: [
      {
        stampUrl: { type: String },
        stampName: { type: String },
        userIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      },
    ],
    // 削除・編集
    deleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
    edited: { type: Boolean, default: false },
    editedAt: { type: Date },
    // 不在着信
    isMissedCall: { type: Boolean, default: false },
    // 通話履歴
    isCallHistory: { type: Boolean, default: false },
    callDuration: { type: Number, default: 0 }, // 秒
    // スタンプ（スティッカー）
    isSticker: { type: Boolean, default: false },
    stickerUrl: { type: String, default: null },
    stickerName: { type: String, default: null },
  },
  { timestamps: true },
);

// インデックス
ChatMessageSchema.index({ fromUserId: 1, toUserId: 1, createdAt: -1 });
ChatMessageSchema.index({ roomId: 1, createdAt: -1 });
ChatMessageSchema.index({ toUserId: 1, read: 1 });

// 勤怠スキーマ
const AttendanceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  date: { type: Date, required: true, default: Date.now },
  checkIn: { type: Date },
  checkOut: { type: Date },
  lunchStart: { type: Date },
  lunchEnd: { type: Date },
  workingHours: { type: Number },
  totalHours: { type: Number },
  taskDescription: { type: String },
  status: {
    type: String,
    enum: ["正常", "遅刻", "早退", "欠勤", "有休", "午前休", "午後休", "休暇"],
    default: "正常",
  },
  isConfirmed: { type: Boolean, default: false },
  confirmedAt: { type: Date },
  confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  notes: { type: String },
  isGpsVerified: { type: Boolean, default: false }, // GPS認証による打刻か否か
});

// 掲示板投稿スキーマ
const BoardPostSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    content: { type: String, required: true },
    tags: [String],
    attachments: [{ name: String, url: String }],
    pinned: { type: Boolean, default: false },
    authorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    views: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
  },
  { timestamps: true },
);

// 掲示板コメントスキーマ
const BoardCommentSchema = new mongoose.Schema({
  postId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "BoardPost",
    required: true,
  },
  authorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  content: { type: String, required: true },
  mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }], // メンションされたユーザー
  editedAt: { type: Date }, // 編集日時
  createdAt: { type: Date, default: Date.now },
});

// 残業申請スキーマ
const OvertimeRequestSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
    },
    // ── 事前申請 / 事後申請 ──
    requestTiming: {
      type: String,
      enum: ["pre", "post"], // pre: 事前申請, post: 事後申請
      required: true,
      default: "pre",
    },
    date: { type: Date, required: true }, // 残業日（事前=予定日 / 事後=実施日）
    startTime: { type: String, required: true }, // 開始時刻 "HH:MM"（事前=予定 / 事後=実績）
    endTime: { type: String, required: true }, // 終了時刻 "HH:MM"（事前=予定 / 事後=実績）
    hours: { type: Number, required: true }, // 残業時間数
    // 事後申請専用: 実際に使用した時間（事前申請で承認後に事後実績として更新する場合）
    actualStartTime: { type: String },
    actualEndTime: { type: String },
    actualHours: { type: Number },
    reason: { type: String, required: true }, // 残業理由
    type: {
      type: String,
      enum: ["通常残業", "休日出勤", "深夜残業", "その他"],
      default: "通常残業",
    },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "canceled"],
      default: "pending",
    },
    processedAt: { type: Date },
    processedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    rejectReason: { type: String },
    notes: { type: String },
  },
  { timestamps: true },
);

// 給与設定スキーマ
const PayrollSettingSchema = new mongoose.Schema({
  companyName: String,
  payDay: { type: Number, default: 25 },
  defaultAllowances: [{ name: String, amount: Number }],
  defaultDeductions: [{ name: String, amount: Number }],
});

// ─── Issue #20: 社員別給与マスタ ────────────────────────────────────────────
const PayrollMasterSchema = new mongoose.Schema({
  employeeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Employee",
    required: true,
    unique: true,
  },
  baseSalary: { type: Number, default: 0 }, // 基本給（月額）
  // 手当
  positionAllowance: { type: Number, default: 0 }, // 役職手当
  housingAllowance: { type: Number, default: 0 }, // 住宅手当
  familyAllowance: { type: Number, default: 0 }, // 家族手当
  commuteAllowance: { type: Number, default: 0 }, // 通勤手当（非課税）
  otherAllowances: [{ name: String, amount: { type: Number, default: 0 } }],
  // 控除（固定）
  healthInsurance: { type: Number, default: 0 }, // 健康保険料（手動設定 or 自動）
  nursingInsurance: { type: Number, default: 0 }, // 介護保険料
  pensionInsurance: { type: Number, default: 0 }, // 厚生年金保険料
  employmentInsurance: { type: Number, default: 0 }, // 雇用保険料
  // 計算フラグ
  autoCalcInsurance: { type: Boolean, default: true }, // 保険料自動計算
  dependents: { type: Number, default: 0 }, // 扶養人数（所得税計算用）
  // 残業単価設定（自動計算 or 手動）
  hourlyRate: { type: Number, default: 0 }, // 時間単価（0=基本給から自動計算）
  workingDaysPerMonth: { type: Number, default: 20 }, // 月の所定労働日数
  workingHoursPerDay: { type: Number, default: 8 }, // 1日の所定労働時間
  updatedAt: { type: Date, default: Date.now },
});

const PayrollRunSchema = new mongoose.Schema(
  {
    periodFrom: Date,
    periodTo: Date,
    fiscalYear: Number,
    locked: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  },
  { timestamps: true },
);

// 給与明細スキーマ
const PayrollSlipSchema = new mongoose.Schema(
  {
    runId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PayrollRun",
      required: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
    },
    workDays: { type: Number, default: 0 },
    absentDays: { type: Number, default: 0 },
    lateCount: { type: Number, default: 0 },
    earlyLeaveCount: { type: Number, default: 0 },
    overtimeHours: { type: Number, default: 0 },
    nightHours: { type: Number, default: 0 },
    holidayHours: { type: Number, default: 0 },
    holidayNightHours: { type: Number, default: 0 },
    dailySalary: { type: Number, default: 0 },
    absentDeduction: { type: Number, default: 0 },
    lateDeduction: { type: Number, default: 0 },
    earlyLeaveDeduction: { type: Number, default: 0 },
    overtimeUnit: { type: Number, default: 0 },
    nightUnit: { type: Number, default: 0 },
    holidayUnit: { type: Number, default: 0 },
    holidayNightUnit: { type: Number, default: 0 },
    allowances: [{ name: String, amount: { type: Number, default: 0 } }],
    deductions: [{ name: String, amount: { type: Number, default: 0 } }],
    commute: {
      nonTax: { type: Number, default: 0 },
      tax: { type: Number, default: 0 },
    },
    incomeTax: { type: Number, default: 0 },
    baseSalary: { type: Number, default: 0 },
    gross: { type: Number, default: 0 },
    net: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ["draft", "issued", "locked", "paid"],
      default: "draft",
    },
    notes: String,
    confirmedAt: { type: Date }, // 社員が「確認した」を押した日時
    confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

// 承認リクエストスキーマ
const ApprovalRequestSchema = new mongoose.Schema({
  employeeId: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  year: { type: Number, required: true },
  month: { type: Number, required: true },
  status: {
    type: String,
    enum: ["pending", "approved", "rejected", "returned"],
    default: "pending",
  },
  requestedAt: { type: Date, default: Date.now },
  processedAt: { type: Date },
  processedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  returnReason: { type: String },
});

// 目標設定スキーマ
const goalSchema = new mongoose.Schema({
  title: { type: String, required: true },
  description: String,
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  ownerName: { type: String, required: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  createdByName: { type: String },
  progress: { type: Number, default: 0 },
  grade: String,
  deadline: Date,
  status: {
    type: String,
    enum: [
      "draft",
      "pending1",
      "approved1",
      "pending2",
      "approved2",
      "completed",
      "rejected",
    ],
    default: "draft",
  },
  currentApprover: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  history: [
    {
      action: {
        type: String,
        enum: [
          "create",
          "edit",
          "delete",
          "evaluate",
          "submit1",
          "approve1",
          "reject1",
          "submit2",
          "approve2",
          "reject2",
        ],
      },
      by: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
      date: { type: Date, default: Date.now },
      comment: String,
    },
  ],
  goalLevel: { type: String, enum: ["低", "中", "高"], default: "中" },
  actionPlan: String,
  createdAt: { type: Date, default: Date.now },
});

// 休暇申請スキーマ
const LeaveRequestSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  employeeId: { type: String, required: true },
  name: { type: String, required: true },
  department: { type: String, required: true },
  leaveType: {
    type: String,
    required: true,
    enum: ["有給", "病欠", "慶弔", "その他", "午前休", "午後休", "早退", "時間休暇"],
  },
  halfDay: { type: String, enum: ["AM", "PM", null], default: null }, // 午前休・午後休フラグ
  earlyLeaveTime: { type: String, default: null }, // 早退時刻 "HH:MM"
  // 契約社員向け「時間休暇」用（契約時間バジェットから時間単位で消費）
  startTime: { type: String, default: null }, // "HH:MM"
  endTime: { type: String, default: null }, // "HH:MM"
  hours: { type: Number, default: null }, // 消費時間数
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  days: { type: Number, required: true },
  reason: { type: String, required: true },
  status: {
    type: String,
    enum: ["pending", "approved", "rejected", "canceled"],
    default: "pending",
  },
  createdAt: { type: Date, default: Date.now },
  processedAt: { type: Date },
  processedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  notes: { type: String },
});

// 半期評価フィードバックスキーマ
const SemiAnnualFeedbackSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  predictedGrade: String,
  predictedScore: Number,
  agree: { type: Boolean },
  comment: String,
  // 自己評価（各カテゴリ 1〜5 の星評価）
  selfRatings: {
    attendance: { type: Number, min: 1, max: 5 },
    goal: { type: Number, min: 1, max: 5 },
    quality: { type: Number, min: 1, max: 5 },
    overtime: { type: Number, min: 1, max: 5 },
    leave: { type: Number, min: 1, max: 5 },
  },
  // 次期コミットメント
  commitment: { type: String, maxlength: 500 },
  // 上司へのアピール（管理者側に表示）
  appeal: { type: String, maxlength: 500 },
  createdAt: { type: Date, default: Date.now },
});

// 入社前テスト応募スキーマ
const PretestSubmissionSchema = new mongoose.Schema({
  name: String,
  email: String,
  answers: Object,
  score: Number,
  total: Number,
  lang: String,
  perQuestionScores: Object,
  startedAt: { type: Date },
  endedAt: { type: Date },
  durationSeconds: { type: Number },
  createdAt: { type: Date, default: Date.now },
});

// 入社前テスト合否設定スキーマ
const PretestConfigSchema = new mongoose.Schema({
  passScore: { type: Number, default: 60 }, // 合格ライン（点数）
  passPercent: { type: Number, default: 60 }, // 合格ライン（%）
  usePercent: { type: Boolean, default: true }, // true=% で判定、false=点数で判定
  notifyEmails: [{ type: String }], // 採用担当メールアドレス
  autoSendReport: { type: Boolean, default: true }, // 自動メール送信ON/OFF
  updatedAt: { type: Date, default: Date.now },
});

// 休暇残日数スキーマ
const LeaveBalanceSchema = new mongoose.Schema({
  employeeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Employee",
    required: true,
    unique: true,
  },
  paid: { type: Number, default: 0 }, // 有給
  sick: { type: Number, default: 0 }, // 病欠
  special: { type: Number, default: 0 }, // 慶弔
  other: { type: Number, default: 0 }, // その他
  // 契約社員向け：契約時間休暇（例：140〜180時間の契約時間内で消費する時間休暇）
  contractHourlyTotal: { type: Number, default: 0 }, // 契約時間の総枠（時間）
  contractHourlyUsed: { type: Number, default: 0 }, // 使用済み時間
  updatedAt: { type: Date, default: Date.now },
  history: [
    {
      grantedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      leaveType: { type: String },
      delta: { type: Number },
      note: { type: String },
      at: { type: Date, default: Date.now },
    },
  ],
});

// 会社規定スキーマ
const CompanyRuleSchema = new mongoose.Schema(
  {
    category: { type: String, required: true }, // 例: '就業規則', '休暇規定' など
    title: { type: String, required: true },
    content: { type: String, default: "" },
    order: { type: Number, default: 0 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    attachments: [
      {
        originalName: { type: String }, // 元のファイル名
        filename: { type: String }, // サーバー上のファイル名
        mimetype: { type: String },
        size: { type: Number },
      },
    ],
  },
  { timestamps: true },
);

// スキルシートスキーマ
const SkillSheetSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      unique: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // 基本情報
    nameKana: { type: String, default: "" }, // 氏名（カナ）
    birthDate: { type: String, default: "" }, // 生年月日
    age: { type: Number },
    gender: { type: String, default: "" },
    nearestStation: { type: String, default: "" }, // 最寄り駅
    experience: { type: Number, default: 0 }, // IT経験年数
    // 自己PR・資格
    selfPR: { type: String, default: "" },
    certifications: [{ name: String, acquiredDate: String }],
    // スキル評価 (各項目: 0〜5 ★)
    skills: {
      languages: [{ name: String, level: Number }], // プログラミング言語
      frameworks: [{ name: String, level: Number }], // FW/ライブラリ
      databases: [{ name: String, level: Number }], // DB
      infra: [{ name: String, level: Number }], // インフラ/クラウド
      tools: [{ name: String, level: Number }], // ツール
    },
    // 職務経歴
    projects: [
      {
        periodFrom: String, // YYYY/MM
        periodTo: String, // YYYY/MM or '現在'
        projectName: String,
        client: String,
        industry: String,
        team: Number, // チーム人数
        role: String, // 担当役割
        description: String, // 案件概要
        techStack: String, // 使用技術
        tasks: {
          requirement: { type: Boolean, default: false },
          basicDesign: { type: Boolean, default: false },
          detailDesign: { type: Boolean, default: false },
          development: { type: Boolean, default: false },
          testing: { type: Boolean, default: false },
          operation: { type: Boolean, default: false },
          management: { type: Boolean, default: false },
        },
      },
    ],
  },
  { timestamps: true },
);

// 日報スキーマ
const DailyReportSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    reportDate: { type: Date, required: true },
    content: { type: String, required: true },
    achievements: { type: String },
    issues: { type: String },
    tomorrow: { type: String },
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }], // 本文メンション
    attachments: [
      {
        // 本文添付ファイル
        originalName: { type: String },
        filename: { type: String },
        mimetype: { type: String },
        size: { type: Number },
      },
    ],
    comments: [
      {
        authorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        authorName: { type: String },
        text: { type: String },
        mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }], // コメントメンション
        attachments: [
          {
            // コメント添付ファイル
            originalName: { type: String },
            filename: { type: String },
            mimetype: { type: String },
            size: { type: Number },
          },
        ],
        editedAt: { type: Date },
        at: { type: Date, default: Date.now },
        reactions: [
          {
            emoji: { type: String, required: true },
            userId: {
              type: mongoose.Schema.Types.ObjectId,
              ref: "User",
              required: true,
            },
            userName: { type: String },
          },
        ],
      },
    ],
    reactions: [
      {
        emoji: { type: String, required: true },
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        userName: { type: String },
      },
    ],
  },
  { timestamps: true },
);

// 通知スキーマ
const NotificationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    }, // 受信者
    type: { type: String, required: true },
    // タイプ例: 'comment'|'reaction'|'goal_deadline'|'attendance_missing'|'leave_approved'|'leave_rejected'|'ai_advice'
    title: { type: String, required: true },
    body: { type: String, default: "" },
    link: { type: String, default: "" }, // クリック先URL
    isRead: { type: Boolean, default: false },
    fromUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // 送信者（システム通知はnull）
    fromName: { type: String, default: "" },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} }, // 追加データ
  },
  { timestamps: true },
);

// 従業員スキーマ
const EmployeeSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
    unique: true,
  },
  employeeId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  department: { type: String, required: true },
  position: { type: String, required: true },
  joinDate: { type: Date, required: true },
  contact: { type: String },
  email: { type: String },
  // Issue #19: 組織拡張フィールド
  departmentId: { type: mongoose.Schema.Types.ObjectId, ref: "Department" }, // 部署参照
  orgRole: {
    type: String,
    enum: ["admin", "manager", "team_leader", "employee"],
    default: "employee",
  },
  reportsTo: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" }, // 上司
  concurrentDepts: [{ type: String }], // 兼務部署名リスト
  photo: { type: String }, // プロフィール写真（/uploads配下の相対パス）
  // 契約社員向け：時間休暇制度
  // 正社員は有給休暇（LeaveBalance.paid）を使用、契約社員は契約時間内の「時間休暇」を使用
  employmentType: {
    type: String,
    enum: ["正社員", "契約社員"],
    default: "正社員",
  },
});

// モデル export
const User = mongoose.model("User", UserSchema);
// GPS承認済み場所スキーマ
const ApprovedLocationSchema = new mongoose.Schema({
  name: { type: String, required: true }, // 場所名（例：本社、テレワーク可）
  latitude: { type: Number, required: true }, // 緯度
  longitude: { type: Number, required: true }, // 経度
  radius: { type: Number, required: true, default: 200 }, // 許容半径（メートル）
  isActive: { type: Boolean, default: true },
  // 空配列 = 全員OK、IDが入っている場合 = そのユーザーのみ打刻可能
  allowedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  // IPアドレス条件: 空配列 = IP制限なし（GPSのみで判定）
  // 値が入っている場合、接続元IPがこのリストに含まれる場合のみ打刻を許可
  // （例: "123.45.67.89" のような固定IPを登録）
  allowedIps: [{ type: String }],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  createdAt: { type: Date, default: Date.now },
});

const Attendance = mongoose.model("Attendance", AttendanceSchema);
const Employee = mongoose.model("Employee", EmployeeSchema);
const BoardPost = mongoose.model("BoardPost", BoardPostSchema);
const BoardComment = mongoose.model("BoardComment", BoardCommentSchema);
const PayrollSlip = mongoose.model("PayrollSlip", PayrollSlipSchema);
const PayrollRun = mongoose.model("PayrollRun", PayrollRunSchema);
const PayrollMaster = mongoose.model("PayrollMaster", PayrollMasterSchema);
const ApprovalRequest = mongoose.model(
  "ApprovalRequest",
  ApprovalRequestSchema,
);
const Goal = mongoose.model("Goal", goalSchema);
const LeaveRequest = mongoose.model("LeaveRequest", LeaveRequestSchema);
const SemiAnnualFeedback = mongoose.model(
  "SemiAnnualFeedback",
  SemiAnnualFeedbackSchema,
);
const PretestSubmission = mongoose.model(
  "PretestSubmission",
  PretestSubmissionSchema,
);
const LeaveBalance = mongoose.model("LeaveBalance", LeaveBalanceSchema);
const CompanyRule = mongoose.model("CompanyRule", CompanyRuleSchema);
const DailyReport = mongoose.model("DailyReport", DailyReportSchema);
const SkillSheet = mongoose.model("SkillSheet", SkillSheetSchema);
const Notification = mongoose.model("Notification", NotificationSchema);
const OvertimeRequest = mongoose.model(
  "OvertimeRequest",
  OvertimeRequestSchema,
);
const ApprovedLocation = mongoose.model(
  "ApprovedLocation",
  ApprovedLocationSchema,
);
const PretestConfig = mongoose.model("PretestConfig", PretestConfigSchema);
const PayrollSetting = mongoose.model("PayrollSetting", PayrollSettingSchema);

// ─── Issue #19: 部署（Department）スキーマ ──────────────────────────────────
const DepartmentSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true }, // 部署名
  code: { type: String, default: "" }, // 部署コード
  parentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Department",
    default: null,
  }, // 親部署（階層）
  managerId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" }, // 部門長
  description: { type: String, default: "" },
  order: { type: Number, default: 0 }, // 表示順
  isActive: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
});
const Department = mongoose.model("Department", DepartmentSchema);

const IntegrationConfigSchema = new mongoose.Schema({
  // 連携サービス識別子: 'slack' | 'line_works' | 'freee' | 'money_forward'
  service: { type: String, required: true, unique: true },
  enabled: { type: Boolean, default: false },
  // 暗号化して保存するフィールド（iv:encrypted 形式の文字列）
  webhookUrl: { type: String, default: "" }, // Slack / LINE WORKS Webhook URL
  apiKey: { type: String, default: "" }, // freee client_secret など
  clientId: { type: String, default: "" }, // freee / マネフォ client_id
  accessToken: { type: String, default: "" }, // OAuth アクセストークン
  refreshToken: { type: String, default: "" }, // OAuth リフレッシュトークン
  // Slack固有
  channel: { type: String, default: "" },
  // LINE WORKS固有
  botId: { type: String, default: "" },
  channelId: { type: String, default: "" },
  // マネーフォワード固有
  companyId: { type: String, default: "" },
  // 通知イベント設定
  notifyEvents: {
    leaveApproval: { type: Boolean, default: true },
    overtimeApproval: { type: Boolean, default: true },
    attendanceMissing: { type: Boolean, default: true },
    dailyReportReminder: { type: Boolean, default: false },
  },
  updatedAt: { type: Date, default: Date.now },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
});
const IntegrationConfig = mongoose.model(
  "IntegrationConfig",
  IntegrationConfigSchema,
);

const ChatRoom = mongoose.model("ChatRoom", ChatRoomSchema);
const ChatMessage = mongoose.model("ChatMessage", ChatMessageSchema);

// ─── チャット用スタンプ ─────────────────────────────────────────────────────
const StampSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    category: { type: String, default: "その他", trim: true },
    gridfsId: { type: mongoose.Types.ObjectId, required: true },
    mimeType: { type: String, required: true },
    scope: { type: String, enum: ["personal", "team"], default: "team" },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  { timestamps: true },
);
const Stamp = mongoose.model("Stamp", StampSchema);

// ─── ユーザー別タスク接続設定 ──────────────────────────────────────────────
const UserTaskConfigSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  service: { type: String, required: true },
  enabled: { type: Boolean, default: false },
  webhookUrl: { type: String, default: "" },
  apiKey: { type: String, default: "" },
  clientId: { type: String, default: "" },
  accessToken: { type: String, default: "" },
  channel: { type: String, default: "" },
  updatedAt: { type: Date, default: Date.now },
});
UserTaskConfigSchema.index({ userId: 1, service: 1 }, { unique: true });
const UserTaskConfig = mongoose.model("UserTaskConfig", UserTaskConfigSchema);

// ─── クラウドドライブ: フォルダ ────────────────────────────────────────────
const CloudFolderSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    parentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CloudFolder",
      default: null,
    },
    isPublic: { type: Boolean, default: false }, // 全社員に公開
    sharedWith: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        canEdit: { type: Boolean, default: false },
      },
    ],
    color: { type: String, default: "#f59e0b" }, // フォルダアイコン色
  },
  { timestamps: true },
);
CloudFolderSchema.index({ ownerId: 1, parentId: 1 });
const CloudFolder = mongoose.model("CloudFolder", CloudFolderSchema);

// ─── クラウドドライブ: ファイル ────────────────────────────────────────────
const CloudFileSchema = new mongoose.Schema(
  {
    name: { type: String, required: true }, // 表示名（変更可）
    originalName: { type: String, required: true }, // アップロード時の元ファイル名
    filePath: { type: String, default: null }, // ディスク上のパス（バイナリ系）
    mimeType: { type: String, default: "application/octet-stream" },
    size: { type: Number, default: 0 }, // bytes
    folderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CloudFolder",
      default: null,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    isPublic: { type: Boolean, default: false },
    sharedWith: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        canEdit: { type: Boolean, default: false },
      },
    ],
    // テキスト系ファイルのリアルタイム同時編集用
    textContent: { type: String, default: null },
    version: { type: Number, default: 0 }, // 楽観的ロック
    lastEditedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    lastEditedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
CloudFileSchema.index({ ownerId: 1, folderId: 1 });
CloudFileSchema.index({ isPublic: 1 });
const CloudFile = mongoose.model("CloudFile", CloudFileSchema);

// ─── スケジューラ ──────────────────────────────────────────────────────────
const ScheduleSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    description: { type: String, default: "" },
    location: { type: String, default: "" },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    allDay: { type: Boolean, default: false },
    type: {
      type: String,
      enum: ["meeting", "event", "other"],
      default: "meeting",
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    attendees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    attendeeStatus: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        status: {
          type: String,
          enum: ["pending", "accepted", "declined"],
          default: "pending",
        },
        updatedAt: { type: Date },
      },
    ],
    chatRoomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ChatRoom",
      default: null,
    },
    color: { type: String, default: "#3b82f6" },
    tags: [{ type: String }],
    visibility: {
      type: String,
      enum: ["private", "public"],
      default: "private",
    },
    isDeleted: { type: Boolean, default: false },
    reminderSent: { type: Boolean, default: false }, // 5分前リマインダー送信済みフラグ
    seriesId: { type: String, default: null }, // 繰り返しシリーズID
    attachments: [
      {
        attachType: { type: String, enum: ["file", "url"], required: true },
        name: { type: String, default: "" },
        url: { type: String, default: "" },
        originalName: { type: String, default: "" },
        storedName: { type: String, default: "" },
        filePath: { type: String, default: "" },
        mimeType: { type: String, default: "" },
        size: { type: Number, default: 0 },
        addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        addedAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);
ScheduleSchema.index({ startAt: 1, endAt: 1 });
ScheduleSchema.index({ createdBy: 1 });
ScheduleSchema.index({ attendees: 1 });
ScheduleSchema.index({ seriesId: 1 });
const Schedule = mongoose.model("Schedule", ScheduleSchema);

// ─── スケジュールコメント ────────────────────────────────────────────────────
const ScheduleCommentSchema = new mongoose.Schema(
  {
    scheduleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Schedule",
      required: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    userName: { type: String, default: "" },
    body: { type: String, required: true, maxlength: 2000 },
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    editedAt: { type: Date },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);
const ScheduleComment = mongoose.model(
  "ScheduleComment",
  ScheduleCommentSchema,
);

// ─── スケジュールコメント既読管理 ────────────────────────────────────────────
const ScheduleCommentReadSchema = new mongoose.Schema({
  scheduleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Schedule",
    required: true,
  },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  lastReadAt: { type: Date, default: Date.now },
});
ScheduleCommentReadSchema.index({ scheduleId: 1, userId: 1 }, { unique: true });
const ScheduleCommentRead = mongoose.model(
  "ScheduleCommentRead",
  ScheduleCommentReadSchema,
);

// ─── ユーザー別タスク期限日ローカル上書き ───────────────────────────────────
const TaskDueDateSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  service: { type: String, required: true },
  taskId: { type: String, required: true },
  dueDate: { type: String, default: "" },
  updatedAt: { type: Date, default: Date.now },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
});
TaskDueDateSchema.index({ userId: 1, service: 1, taskId: 1 }, { unique: true });
const TaskDueDate = mongoose.model("TaskDueDate", TaskDueDateSchema);

// ─── ワークフロー（承認ワークフロー機能） ───────────────────────────────────
const WorkflowSchema = new mongoose.Schema(
  {
    // 基本情報
    title: { type: String, required: true },
    applicationType: { type: String, required: true },
    description: { type: String, default: "" },
    formId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkflowForm",
      default: null,
    },
    formVersion: { type: Number, default: 1 },
    formData: { type: mongoose.Schema.Types.Mixed, default: {} },
    serialNo: { type: String, default: "" },

    // 申請者情報
    applicantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    applicantDept: { type: String, default: "" },
    applicantRole: { type: String, default: "" },
    submittedAt: { type: Date, default: null },

    // ステータス
    status: {
      type: String,
      enum: ["draft", "submitted", "approved", "returned", "rejected"],
      default: "draft",
    },

    // 現在の承認ステップ
    currentStep: { type: Number, default: 0 },

    // 承認経路
    approvers: [
      {
        step: { type: Number, required: true },
        approverId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        roleName: { type: String, default: "" },
        approvalType: { type: String, enum: ["all", "any"], default: "all" },
        groupKey: { type: String, default: "" },
        delegatedFrom: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        status: {
          type: String,
          enum: ["pending", "approved", "returned", "rejected", "skipped"],
          default: "pending",
        },
        actedAt: { type: Date, default: null },
        comment: { type: String, default: "" },
      },
    ],

    // ディスカッション
    comments: [
      {
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        userName: { type: String, default: "" },
        body: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],

    // 履歴
    histories: [
      {
        action: {
          type: String,
          enum: [
            "created",
            "submitted",
            "approved",
            "returned",
            "rejected",
            "resubmitted",
            "delegated",
            "commented",
          ],
        },
        actedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        actedByName: { type: String, default: "" },
        step: { type: Number, default: 0 },
        comment: { type: String, default: "" },
        actedAt: { type: Date, default: Date.now },
      },
    ],

    // 書類発行依頼（applicationType: '書類発行依頼'）の発行状況
    issuance: {
      issued: { type: Boolean, default: false },
      issuedAt: { type: Date, default: null },
      issuedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      issuedByName: { type: String, default: "" },
      note: { type: String, default: "" },
      files: [
        {
          fileId: { type: mongoose.Schema.Types.ObjectId },
          filename: { type: String, default: "" },
          originalName: { type: String, default: "" },
          mimeType: { type: String, default: "" },
          uploadedAt: { type: Date, default: Date.now },
        },
      ],
    },

    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true },
);

WorkflowSchema.index({ applicantId: 1, createdAt: -1 });
WorkflowSchema.index({ "approvers.approverId": 1, status: 1 });
WorkflowSchema.index({ status: 1, currentStep: 1 });
WorkflowSchema.index({ serialNo: 1 });
const Workflow = mongoose.model("Workflow", WorkflowSchema);

// ─── ワークフロー: 申請フォーム定義 ────────────────────────────────────────
const WorkflowFormSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    description: { type: String, default: "" },
    category: { type: String, default: "" },
    version: { type: Number, default: 1 },
    fields: [
      {
        key: { type: String, required: true },
        label: { type: String, required: true },
        type: {
          type: String,
          enum: [
            "text",
            "textarea",
            "number",
            "date",
            "select",
            "radio",
            "checkbox",
            "employee",
            "department",
            "currency",
            "formula",
            "stamp",
          ],
          required: true,
        },
        required: { type: Boolean, default: false },
        options: [{ label: String, value: String }],
        placeholder: { type: String, default: "" },
        defaultValue: { type: mongoose.Schema.Types.Mixed, default: null },
        formula: { type: String, default: "" },
        autoFill: { type: String, default: "" },
        visibleWhen: { type: mongoose.Schema.Types.Mixed, default: null },
      },
    ],
    layout: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);
const WorkflowForm = mongoose.model("WorkflowForm", WorkflowFormSchema);

// ─── ワークフロー: 承認フローテンプレート ──────────────────────────────────
const WorkflowFlowTemplateSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    applicationType: { type: String, required: true },
    departmentScope: [{ type: String }],
    conditions: [
      {
        field: String,
        operator: String,
        value: mongoose.Schema.Types.Mixed,
      },
    ],
    steps: [
      {
        step: { type: Number, required: true },
        name: { type: String, default: "" },
        approverType: {
          type: String,
          enum: ["user", "role", "manager", "department_manager", "group"],
          required: true,
        },
        approverValue: { type: String, default: "" },
        approvalType: { type: String, enum: ["all", "any"], default: "all" },
        allowDelegate: { type: Boolean, default: false },
        returnToStep: { type: Number, default: 0 },
      },
    ],
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);
const WorkflowFlowTemplate = mongoose.model(
  "WorkflowFlowTemplate",
  WorkflowFlowTemplateSchema,
);

// 監査ログスキーマ
const AuditLogSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  username: { type: String, default: "" },
  action: {
    type: String,
    required: true,
    enum: [
      "login",
      "login_failed",
      "login_2fa_sent",
      "login_2fa_failed",
      "logout",
      "create",
      "created",
      "update",
      "delete",
      "approve",
      "approved",
      "reject",
      "rejected",
      "export",
      "view",
      "submitted",
      "resubmitted",
      "returned",
      "commented",
      "checkin_failed",
      "checkout_failed",
    ],
  },
  category: { type: String, default: "" }, // auth / attendance / leave / goals / user / hr / etc.
  targetId: { type: String, default: "" },
  targetModel: { type: String, default: "" },
  detail: { type: String, default: "" },
  ipAddress: { type: String, default: "" },
  userAgent: { type: String, default: "" },
  result: { type: String, enum: ["success", "failure"], default: "success" },
  createdAt: { type: Date, default: Date.now },
});
AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ userId: 1, createdAt: -1 });
AuditLogSchema.index({ action: 1, createdAt: -1 });
const AuditLog = mongoose.model("AuditLog", AuditLogSchema);
// ─── 通話AI議事録スキーマ ─────────────────────────────────────────────────────
const CallSummarySchema = new mongoose.Schema(
  {
    recordingMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ChatMessage",
      required: true,
      unique: true,
    },
    recordingUrl: { type: String, default: "" },
    transcript: { type: String, default: "" },
    summary: {
      overview: { type: String, default: "" },
      decisions: [{ type: String }],
      todos: [{ type: String }],
      issues: [{ type: String }],
      nextActions: [{ type: String }],
    },
    // pending | transcribing | transcribed | summarizing | done | error
    status: {
      type: String,
      enum: [
        "pending",
        "transcribing",
        "transcribed",
        "summarizing",
        "done",
        "error",
      ],
      default: "pending",
    },
    errorMessage: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);
const CallSummary = mongoose.model("CallSummary", CallSummarySchema);

// ==============================
// 契約管理スキーマ
// ==============================
const ContractSchema = new mongoose.Schema(
  {
    // 基本情報
    name: { type: String, required: true }, // 契約名
    contractType: {
      // 契約種別（管理者が追加可能なため enum なし）
      type: String,
      required: true,
    },
    counterparty: { type: String, required: true }, // 契約先
    startDate: { type: Date }, // 契約開始日
    endDate: { type: Date }, // 契約終了日
    autoRenew: { type: Boolean, default: false }, // 自動更新有無
    renewalPeriodMonths: { type: Number, default: 12 }, // 更新周期（月）
    // 担当・部署
    responsibleUser: { type: String, default: "" }, // 契約担当者名
    department: { type: String, default: "" }, // 部署別アクセス制御用
    // ステータス
    status: {
      type: String,
      enum: [
        "draft",
        "active",
        "pending_approval",
        "expiring_soon",
        "expired",
        "renewed",
        "canceled",
      ],
      default: "active",
    },
    // 承認フロー
    approvalFlow: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        username: { type: String, default: "" },
        order: { type: Number },
        status: {
          type: String,
          enum: ["pending", "approved", "rejected", "returned"],
          default: "pending",
        },
        comment: { type: String, default: "" },
        actedAt: { type: Date, default: null },
      },
    ],
    approvalStatus: {
      type: String,
      enum: ["none", "pending", "approved", "rejected", "returned"],
      default: "none",
    },
    // メモ・備考
    notes: { type: String, default: "" },
    // 添付ファイル（PDF等・複数・バージョン管理）
    attachments: [
      {
        originalName: { type: String },
        filename: { type: String },
        mimetype: { type: String },
        size: { type: Number },
        uploadedAt: { type: Date, default: Date.now },
        uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        version: { type: Number, default: 1 },
        isCurrent: { type: Boolean, default: true },
        label: { type: String, default: "" }, // ファイルラベル（例：「最新版」「旧版」）
      },
    ],
    // 更新履歴
    renewalHistory: [
      {
        renewedAt: { type: Date, default: Date.now },
        previousEndDate: { type: Date },
        newEndDate: { type: Date },
        renewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        notes: { type: String, default: "" },
      },
    ],
    // 通知管理（何日前に通知済みか記録）
    notificationsSent: [{ type: Number }], // 例: [30, 14, 7, 0]
    // 作成者
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // 契約種別ごとの動的カスタムフィールド値
    customFields: { type: Map, of: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);
ContractSchema.index({ endDate: 1, status: 1 });
ContractSchema.index({ counterparty: "text", name: "text" });
const Contract = mongoose.model("Contract", ContractSchema);

// ==============================
// 契約種別設定スキーマ（管理者が項目を管理）
// ==============================
const ContractTypeConfigSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true }, // 種別キー
    label: { type: String, required: true }, // 表示名
    color: { type: String, default: "#6b7280" }, // バッジ色
    isBuiltin: { type: Boolean, default: false }, // 組み込み種別（削除不可）
    isActive: { type: Boolean, default: true }, // 有効/無効
    sortOrder: { type: Number, default: 9999 }, // 表示順
    fields: [
      {
        key: { type: String, required: true }, // フィールドキー
        label: { type: String, required: true }, // 表示ラベル
        fieldType: {
          type: String,
          enum: ["text", "number", "date", "select", "textarea"],
          default: "text",
        },
        required: { type: Boolean, default: false },
        options: [{ type: String }], // select型の選択肢
        enabled: { type: Boolean, default: true },
        order: { type: Number, default: 0 },
        systemField: { type: String }, // 標準フィールドのスキーマキー（例: "counterparty", "status"）
      },
    ],
  },
  { timestamps: true },
);
const ContractTypeConfig = mongoose.model(
  "ContractTypeConfig",
  ContractTypeConfigSchema,
);

// ─── AI操作学習: ユーザー行動ログ ─────────────────────────────────────────────
const UserBehaviorLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // 操作種別
    action: {
      type: String,
      enum: ["page_visit", "feature_use", "click", "search"],
      required: true,
    },
    // 機能名（'attendance','leave','goals','payroll','chat','board',
    //         'approval','skillsheet','schedule','tasks','chatbot','hr','dashboard'）
    feature: { type: String, required: true },
    // 具体的な操作対象（URL、ボタン名など）※最大200文字
    target: { type: String, default: "" },
    // 追加メタ情報
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    // 時間帯・曜日（分析用）
    hour: { type: Number, min: 0, max: 23 },
    dayOfWeek: { type: Number, min: 0, max: 6 },
  },
  { timestamps: true },
);
UserBehaviorLogSchema.index({ userId: 1, createdAt: -1 });
UserBehaviorLogSchema.index({ userId: 1, feature: 1, createdAt: -1 });
const UserBehaviorLog = mongoose.model(
  "UserBehaviorLog",
  UserBehaviorLogSchema,
);

// ─── AI操作学習: ユーザーUI設定・学習結果 ────────────────────────────────────
const UserUIPreferenceSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
    unique: true,
  },
  // AI学習ON/OFF
  aiLearningEnabled: { type: Boolean, default: true },
  // 手動カスタマイズ
  pinnedCards: [{ type: String }],
  hiddenCards: [{ type: String }],
  cardOrder: [{ type: String }],
  // AI学習結果（analyzeAndUpdatePreference で自動更新）
  frequentFeatures: [
    {
      feature: { type: String },
      count: { type: Number, default: 0 },
      lastUsed: { type: Date },
    },
  ],
  peakHours: [{ type: Number }], // よく利用する時間帯（0–23）
  userType: {
    type: String,
    enum: [
      "approver",
      "attendance_fixer",
      "project_manager",
      "chatbot_user",
      "general",
    ],
    default: "general",
  },
  // 通知最適化
  suppressedNotificationTypes: [{ type: String }],
  // 非表示にしたAIおすすめ
  dismissedSuggestions: [{ type: String }],
  lastAnalyzedAt: { type: Date },
  updatedAt: { type: Date, default: Date.now },
});
const UserUIPreference = mongoose.model(
  "UserUIPreference",
  UserUIPreferenceSchema,
);

// ─── カンバンボード ──────────────────────────────────────────────────────────
const KanbanBoardSchema = new mongoose.Schema({
  name: { type: String, required: true },
  description: { type: String, default: "" },
  color: { type: String, default: "#1d4ed8" },
  columns: [
    {
      id: { type: String, required: true },
      name: { type: String, required: true },
      order: { type: Number, default: 0 },
      color: { type: String, default: "#e2e8f0" },
    },
  ],
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  archived: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});
const KanbanBoard = mongoose.model("KanbanBoard", KanbanBoardSchema);

// ─── カンバンタスク（カンバン・ガントチャート共用） ────────────────────────
const KanbanTaskSchema = new mongoose.Schema({
  boardId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "KanbanBoard",
    required: true,
  },
  columnId: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, default: "" },
  assigneeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  startDate: { type: Date, default: null },
  dueDate: { type: Date, default: null },
  priority: { type: String, enum: ["high", "medium", "low", ""], default: "" },
  progress: { type: Number, min: 0, max: 100, default: 0 },
  labels: [{ type: String }],
  dependencies: [{ type: mongoose.Schema.Types.ObjectId, ref: "KanbanTask" }],
  isMilestone: { type: Boolean, default: false },
  order: { type: Number, default: 0 },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  archived: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});
KanbanTaskSchema.index({ boardId: 1, columnId: 1, order: 1 });
const KanbanTask = mongoose.model("KanbanTask", KanbanTaskSchema);

// ─── 投票（日程調整などの簡易アンケート） ────────────────────────────────
const PollOptionSchema = new mongoose.Schema(
  {
    label: { type: String, required: true }, // 例: "12/20(金) 19:00〜"
    votedBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  },
  { _id: true },
);
const PollSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    description: { type: String, default: "" },
    location: { type: String, default: "" }, // 開催場所（任意）
    creatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    options: [PollOptionSchema],
    allowMultiple: { type: Boolean, default: true }, // 複数日程選択可否
    isAnonymous: { type: Boolean, default: false }, // 投票者名を隠すか
    deadline: { type: Date, default: null },
    status: { type: String, enum: ["open", "closed"], default: "open" },
  },
  { timestamps: true },
);
const Poll = mongoose.model("Poll", PollSchema);

// ─── GitHub Issue/PR ↔ チャットルーム 連携 ──────────────────────────────
const GithubLinkSchema = new mongoose.Schema(
  {
    owner: { type: String, required: true },
    repo: { type: String, required: true },
    number: { type: Number, required: true },
    type: { type: String, enum: ["issue", "pr"], default: "issue" },
    title: { type: String, default: "" },
    roomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ChatRoom",
      default: null,
    },
    kanbanTaskId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "KanbanTask",
      default: null,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);
GithubLinkSchema.index({ owner: 1, repo: 1, number: 1 }, { unique: true });
const GithubLink = mongoose.model("GithubLink", GithubLinkSchema);

// ─── AIコード修正機能の利用ログ（トークン使用量・ユーザー別質問回数の集計用） ───
const AiUsageLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    feature: { type: String, default: "github-code-ai-edit" }, // 将来の他機能向け拡張用
    provider: { type: String, default: "" }, // nvidia / openrouter / openai
    model: { type: String, default: "" },
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
    totalTokens: { type: Number, default: 0 },
    success: { type: Boolean, default: true },
  },
  { timestamps: true },
);
const AiUsageLog = mongoose.model("AiUsageLog", AiUsageLogSchema);

module.exports = {
  ChatRoom,
  ChatMessage,
  CallSummary,
  User,
  Attendance,
  Employee,
  BoardPost,
  BoardComment,
  PayrollSlip,
  PayrollRun,
  PayrollMaster,
  ApprovalRequest,
  Goal,
  LeaveRequest,
  SemiAnnualFeedback,
  PretestSubmission,
  LeaveBalance,
  CompanyRule,
  DailyReport,
  SkillSheet,
  Notification,
  OvertimeRequest,
  ApprovedLocation,
  PretestConfig,
  IntegrationConfig,
  Department,
  PayrollSetting,
  UserTaskConfig,
  TaskDueDate,
  CloudFolder,
  CloudFile,
  Workflow,
  WorkflowForm,
  WorkflowFlowTemplate,
  AuditLog,
  Schedule,
  ScheduleComment,
  ScheduleCommentRead,
  Contract,
  ContractTypeConfig,
  Stamp,
  UserBehaviorLog,
  UserUIPreference,
  KanbanBoard,
  KanbanTask,
  Poll,
  GithubLink,
  AiUsageLog,
};

// ═══════════════════════════════════════════════════════════════
// NOKORI 販売サイト用モデル
// ═══════════════════════════════════════════════════════════════

// ── 会員 ──────────────────────────────────────────────────────
const NokoriMemberSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true },
  password: { type: String, required: true },
  name: { type: String, required: true },
  company: { type: String, default: "" },
  department: { type: String, default: "" },
  phone: { type: String, default: "" },
  status: { type: String, enum: ["active", "suspended", "pending"], default: "pending" },
  agreedToTermsAt: { type: Date },
  selectedPlanId: { type: mongoose.Schema.Types.ObjectId, ref: "NokoriPlan" },
  selectedOptions: [{ type: mongoose.Schema.Types.ObjectId, ref: "NokoriOption" }],
  rememberToken: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});
const NokoriMember = mongoose.model("NokoriMember", NokoriMemberSchema);

// ── パスワード再設定トークン ───────────────────────────────────
const NokoriPasswordResetSchema = new mongoose.Schema({
  email: { type: String, required: true },
  token: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});
const NokoriPasswordReset = mongoose.model("NokoriPasswordReset", NokoriPasswordResetSchema);

// ── プラン ────────────────────────────────────────────────────
const NokoriPlanSchema = new mongoose.Schema({
  name: { type: String, required: true },
  code: { type: String, required: true, unique: true },
  description: { type: String, default: "" },
  initialFee: { type: Number, default: 0 },
  monthlyFee: { type: Number, default: 0 },
  maxUsers: { type: Number, default: 0 },
  storageGB: { type: Number, default: 0 },
  features: [String],
  isPopular: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true },
  order: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
});
const NokoriPlan = mongoose.model("NokoriPlan", NokoriPlanSchema);

// ── オプション ────────────────────────────────────────────────
const NokoriOptionSchema = new mongoose.Schema({
  name: { type: String, required: true },
  description: { type: String, default: "" },
  monthlyFee: { type: Number, default: 0 },
  isActive: { type: Boolean, default: true },
  order: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
});
const NokoriOption = mongoose.model("NokoriOption", NokoriOptionSchema);

// ── 加入申請 ──────────────────────────────────────────────────
const NokoriApplicationSchema = new mongoose.Schema({
  memberId: { type: mongoose.Schema.Types.ObjectId, ref: "NokoriMember", required: true },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: "NokoriPlan" },
  optionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "NokoriOption" }],
  status: {
    type: String,
    enum: ["pending", "invoice_sent", "payment_confirmed", "approved", "rejected"],
    default: "pending",
  },
  comment: { type: String, default: "" },
  adminComment: { type: String, default: "" },
  processedAt: { type: Date },
  processedBy: { type: String, default: "" },
  // 請求書関連
  invoiceNo: { type: String, default: "" },
  invoiceAmount: { type: Number, default: 0 },   // 初回請求金額（円）
  invoiceSentAt: { type: Date },
  invoiceNote: { type: String, default: "" },     // 請求書備考
  // 入金確認
  paymentConfirmedAt: { type: Date },
  paymentConfirmedBy: { type: String, default: "" },
  paymentNote: { type: String, default: "" },     // 入金メモ（振込日など）
  createdAt: { type: Date, default: Date.now },
});
const NokoriApplication = mongoose.model("NokoriApplication", NokoriApplicationSchema);

// ── 問い合わせ ────────────────────────────────────────────────
const NokoriInquirySchema = new mongoose.Schema({
  name: { type: String, required: true },
  company: { type: String, default: "" },
  email: { type: String, required: true },
  phone: { type: String, default: "" },
  content: { type: String, required: true },
  status: { type: String, enum: ["open", "in_progress", "closed"], default: "open" },
  reply: { type: String, default: "" },
  repliedAt: { type: Date },
  repliedBy: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
});
const NokoriInquiry = mongoose.model("NokoriInquiry", NokoriInquirySchema);

// ── 資料請求 ──────────────────────────────────────────────────
const NokoriDocumentRequestSchema = new mongoose.Schema({
  name: { type: String, required: true },
  company: { type: String, default: "" },
  email: { type: String, required: true },
  phone: { type: String, default: "" },
  sentAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});
const NokoriDocumentRequest = mongoose.model("NokoriDocumentRequest", NokoriDocumentRequestSchema);

// ── 見積 ──────────────────────────────────────────────────────
const NokoriEstimateSchema = new mongoose.Schema({
  estimateNo: { type: String, required: true, unique: true },
  email: { type: String, default: "" },
  name: { type: String, default: "" },
  company: { type: String, default: "" },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: "NokoriPlan" },
  optionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "NokoriOption" }],
  userCount: { type: Number, default: 1 },
  initialFee: { type: Number, default: 0 },
  monthlyFee: { type: Number, default: 0 },
  firstBillingAmount: { type: Number, default: 0 },
  notes: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
});
const NokoriEstimate = mongoose.model("NokoriEstimate", NokoriEstimateSchema);

// ── お知らせ ──────────────────────────────────────────────────
const NokoriNewsSchema = new mongoose.Schema({
  title: { type: String, required: true },
  content: { type: String, required: true },
  category: { type: String, default: "info" },
  isPublished: { type: Boolean, default: false },
  publishedAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});
const NokoriNews = mongoose.model("NokoriNews", NokoriNewsSchema);

// ── FAQ ───────────────────────────────────────────────────────
const NokoriFAQSchema = new mongoose.Schema({
  question: { type: String, required: true },
  answer: { type: String, required: true },
  category: { type: String, default: "general" },
  order: { type: Number, default: 0 },
  isPublished: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
});
const NokoriFAQ = mongoose.model("NokoriFAQ", NokoriFAQSchema);

// ── デモアカウント ─────────────────────────────────────────────
const NokoriDemoAccountSchema = new mongoose.Schema({
  email: { type: String, required: true },
  password: { type: String, required: true },
  name: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  isActive: { type: Boolean, default: true },
  usedAt: { type: Date },
  createdBy: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
});
const NokoriDemoAccount = mongoose.model("NokoriDemoAccount", NokoriDemoAccountSchema);

// ── 協力会社申請 ───────────────────────────────────────────────
const NokoriPartnerApplicationSchema = new mongoose.Schema({
  companyName: { type: String, required: true },
  contactName: { type: String, required: true },
  email: { type: String, required: true },
  phone: { type: String, default: "" },
  businessType: { type: String, default: "" },
  description: { type: String, default: "" },
  status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
  createdAt: { type: Date, default: Date.now },
});
const NokoriPartnerApplication = mongoose.model("NokoriPartnerApplication", NokoriPartnerApplicationSchema);

// ── コンテンツ管理 ─────────────────────────────────────────────
const NokoriContentSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  title: { type: String, default: "" },
  body: { type: String, default: "" },
  updatedAt: { type: Date, default: Date.now },
});
const NokoriContent = mongoose.model("NokoriContent", NokoriContentSchema);

// ── デモ申請 ──────────────────────────────────────────────────
const NokoriDemoRequestSchema = new mongoose.Schema({
  name:       { type: String, required: true },
  company:    { type: String, default: "" },
  email:      { type: String, required: true },
  phone:      { type: String, default: "" },
  purpose:    { type: String, default: "" },          // 利用目的
  employees:  { type: Number, default: 0 },           // 従業員数
  status:     { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
  demoAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "NokoriDemoAccount", default: null },
  adminNote:  { type: String, default: "" },
  createdAt:  { type: Date, default: Date.now },
});
const NokoriDemoRequest = mongoose.model("NokoriDemoRequest", NokoriDemoRequestSchema);

// ─── エクスポート（NOKORI販売サイト分） ─────────────────────────
const _nokoriModels = {
  NokoriMember,
  NokoriPlan,
  NokoriOption,
  NokoriApplication,
  NokoriInquiry,
  NokoriDocumentRequest,
  NokoriEstimate,
  NokoriNews,
  NokoriFAQ,
  NokoriDemoAccount,
  NokoriDemoRequest,
  NokoriPartnerApplication,
  NokoriPasswordReset,
  NokoriContent,
};

// ═══════════════════════════════════════════════════════════════
// デモDB 透過切り替え（AsyncLocalStorage + Proxy）
//
// 全ての Mongoose モデルを Proxy でラップする。
// デモセッション中は、リクエストスコープで注入された
// デモDB専用モデルに自動的に委譲される。
// 既存のルートファイルは一切変更不要。
// ═══════════════════════════════════════════════════════════════
const { getContextModels } = require("../lib/asyncModels");

// NOKORI販売管理モデルはデモDBに持ち込まない（常にメインDB）
const NOKORI_MODEL_NAMES = new Set(Object.keys(_nokoriModels));

function _makeModelProxy(name, realModel) {
  return new Proxy(realModel, {
    get(target, prop) {
      // Promise として扱われないよう then は常に undefined
      if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
      // NOKORI系モデルは常にメインDB
      if (NOKORI_MODEL_NAMES.has(name)) {
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      }
      const ctx = getContextModels();
      const model = (ctx && ctx[name]) ? ctx[name] : target;
      const v = model[prop];
      return typeof v === "function" ? v.bind(model) : v;
    },
    construct(target, args) {
      if (NOKORI_MODEL_NAMES.has(name)) return new target(...args);
      const ctx = getContextModels();
      const Model = (ctx && ctx[name]) ? ctx[name] : target;
      return new Model(...args);
    },
  });
}

// HR/勤怠系モデル（メインDBのエクスポート）をプロキシ化
const _hrModels = module.exports; // line 1591 時点のエクスポート
const _proxiedHr = {};
for (const [name, model] of Object.entries(_hrModels)) {
  _proxiedHr[name] = _makeModelProxy(name, model);
}

// NOKORI販売系モデルはプロキシ化しない（常にメインDB固定）
module.exports = { ..._proxiedHr, ..._nokoriModels };
