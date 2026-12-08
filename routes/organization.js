// ==============================
// routes/organization.js - 組織図・部署管理・権限管理
// ==============================
"use strict";
const express = require("express");
const router = express.Router();
const { buildPageShell, pageFooter } = require("../lib/renderPage");
const { Department, Employee, User } = require("../models");

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.isAdmin) return res.redirect("/");
  next();
}
function requireLogin(req, res, next) {
  if (!req.session || !req.session.userId) return res.redirect("/login");
  next();
}

function getId(value) {
  return value ? String(value._id || value) : null;
}

async function getOrganizationChartData() {
  const [departments, employeeDocs] = await Promise.all([
    Department.find({ isActive: true }).sort({ order: 1 }).lean(),
    Employee.find().lean(),
  ]);
  const employees = employeeDocs.map((employee) => ({
    id: getId(employee._id),
    name: employee.name || "不明",
    position: employee.position || "",
    orgRole: employee.orgRole || "employee",
    departmentId: getId(employee.departmentId),
    reportsTo: getId(employee.reportsTo),
    concurrentDepts: employee.concurrentDepts || [],
  }));
  const employeeMap = new Map(
    employees.map((employee) => [employee.id, employee]),
  );
  const departmentMap = new Map(
    departments.map((department) => {
      const id = getId(department._id);
      const managerId = getId(department.managerId);
      return [
        id,
        {
          id,
          name: department.name || "",
          code: department.code || "",
          description: department.description || "",
          parentId: getId(department.parentId),
          managerId,
          manager: managerId ? employeeMap.get(managerId) || null : null,
          members: [],
          children: [],
        },
      ];
    }),
  );
  const roots = [];

  for (const employee of employees) {
    const department = departmentMap.get(employee.departmentId);
    if (department) department.members.push(employee);
  }
  for (const department of departmentMap.values()) {
    const parent = departmentMap.get(department.parentId);
    if (parent) parent.children.push(department);
    else roots.push(department);
  }

  const visitedDepartments = new Set();
  function visitDepartment(department) {
    if (visitedDepartments.has(department.id)) return;
    visitedDepartments.add(department.id);
    department.children = department.children.filter((child) => {
      if (visitedDepartments.has(child.id)) return false;
      visitDepartment(child);
      return true;
    });
  }
  roots.forEach(visitDepartment);
  for (const department of departmentMap.values()) {
    if (visitedDepartments.has(department.id)) continue;
    department.parentId = null;
    roots.push(department);
    visitDepartment(department);
  }

  const relationships = [];
  for (const department of departmentMap.values()) {
    if (department.parentId && departmentMap.has(department.parentId)) {
      relationships.push({
        from: department.parentId,
        to: department.id,
        type: "department",
      });
    }
    if (department.managerId && employeeMap.has(department.managerId)) {
      relationships.push({
        from: department.managerId,
        to: department.id,
        type: "manager",
      });
    }
  }
  for (const employee of employees) {
    if (employee.reportsTo && employeeMap.has(employee.reportsTo)) {
      relationships.push({
        from: employee.reportsTo,
        to: employee.id,
        type: "reportsTo",
      });
    }
  }

  return {
    roots,
    employees,
    relationships,
    departmentCount: departmentMap.size,
    employeeCount: employees.length,
  };
}

router.get("/organization/api", requireLogin, async (req, res) => {
  try {
    res.json({ ok: true, ...(await getOrganizationChartData()) });
  } catch (error) {
    console.error("Organization chart API error:", error);
    res.status(500).json({ ok: false, error: "組織図を取得できませんでした" });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /organization - 組織図（全員閲覧可）
// ─────────────────────────────────────────────────────────────
router.get("/organization", requireLogin, async (req, res) => {
  const [employee, chartData] = await Promise.all([
    Employee.findOne({ userId: req.session.userId }).lean(),
    getOrganizationChartData(),
  ]);
  const { roots, employees } = chartData;

  const ROLE_LABEL = {
    admin: "管理者",
    manager: "部門長",
    team_leader: "チームリーダー",
    employee: "社員",
  };
  const ROLE_COLOR = {
    admin: "#7c3aed",
    manager: "#0f6fff",
    team_leader: "#0891b2",
    employee: "#64748b",
  };

  function escapeOrgHtml(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[character],
    );
  }

  function renderNode(dept) {
    const memberHtml = dept.members
      .map((m) => {
        const role = m.orgRole || "employee";
        return `<div class="org-member">
                <div class="org-avatar" style="background:${ROLE_COLOR[role] || "#64748b"}">${escapeOrgHtml((m.name || "?").charAt(0))}</div>
                <div class="org-member-info">
                    <div class="org-member-name">${escapeOrgHtml(m.name || "不明")}</div>
                    <div class="org-member-role">${escapeOrgHtml(m.position)}
                      <span class="org-role-badge" style="background:${ROLE_COLOR[role] || "#64748b"}">${escapeOrgHtml(ROLE_LABEL[role] || role)}</span>
                    </div>
                    ${m.concurrentDepts && m.concurrentDepts.length ? `<div class="org-concurrent">兼務: ${escapeOrgHtml(m.concurrentDepts.join("、"))}</div>` : ""}
                </div>
            </div>`;
      })
      .join("");

    return `
        <li class="org-tree-node" data-dept-id="${escapeOrgHtml(dept.id)}">
            <section class="org-dept-card">
                <header class="org-dept-header">
                    <span class="org-dept-icon" aria-hidden="true">▦</span>
                    <div class="org-dept-heading">
                <h2 class="org-dept-name"><button type="button" class="org-dept-open" data-dept-id="${escapeOrgHtml(dept.id)}" aria-label="${escapeOrgHtml(dept.name)}の詳細を表示">${escapeOrgHtml(dept.name)}</button></h2>
                        ${dept.code ? `<span class="org-dept-code">${escapeOrgHtml(dept.code)}</span>` : ""}
                    </div>
                    <span class="org-dept-count">${dept.members.length}<small>名</small></span>
                </header>
            ${dept.manager ? `<div class="org-dept-manager"><span class="org-manager-label">部門長</span><span class="org-manager-name">${escapeOrgHtml(dept.manager.name)}</span></div>` : ""}
                ${memberHtml ? `<div class="org-members">${memberHtml}</div>` : `<div class="org-members-empty">所属メンバーなし</div>`}
            </section>
            ${dept.children.length ? `<ul class="org-tree-children">${dept.children.map((child) => renderNode(child)).join("")}</ul>` : ""}
        </li>`;
  }

  const treeHtml = roots.length
    ? `<div class="org-chart" role="region" aria-label="組織図" tabindex="0"><ul class="org-tree">${roots.map((root) => renderNode(root)).join("")}</ul></div>`
    : `
        <div style="text-align:center;padding:60px;color:#94a3b8">
            <div style="font-size:40px;margin-bottom:12px">🏢</div>
            <div>部署がまだ登録されていません。</div>
            ${req.session.isAdmin ? '<a href="/admin/departments" style="display:inline-block;margin-top:12px;padding:8px 20px;background:#0f6fff;color:#fff;border-radius:8px;text-decoration:none">部署を追加する</a>' : ""}
        </div>`;

  const content = `
    <style>
        .page-content { max-width:100% !important; }
        .org-wrap { width:100%;max-width:100%;margin:0 auto;padding:24px 16px;color:#1f2937 }
        .org-hero { background:linear-gradient(135deg,#1e3a8a,#3b82f6);color:#fff;border-radius:14px;padding:22px 28px;margin-bottom:24px;display:flex;justify-content:space-between;align-items:center }
        .org-hero h1 { margin:0;font-size:21px }
        .org-actions { display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 4px 10px }
        .org-summary { color:#64748b;font-size:12px }
        .org-action-buttons { display:flex;gap:6px }
        .org-action-btn { display:inline-flex;align-items:center;gap:6px;padding:7px 10px;border:1px solid #d5dfdc;border-radius:6px;background:#fff;color:#355451;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer }
        .org-action-btn:hover { background:#f2f8f6;border-color:#9bbab2 }
        .org-chart { width:100%;overflow:auto;padding:20px 12px 32px;overscroll-behavior-x:contain }
        .org-tree,.org-tree-children { position:relative;display:flex;justify-content:center;width:max-content;min-width:100%;margin:0;padding:24px 0 0;list-style:none }
        .org-tree { padding-top:0 }
        .org-tree-node { position:relative;display:flex;flex-direction:column;align-items:center;padding:24px 14px 0;text-align:left }
        .org-tree > .org-tree-node { padding-top:0 }
        .org-tree > .org-tree-node::before,.org-tree > .org-tree-node::after { display:none }
        .org-tree-node::before,.org-tree-node::after { content:"";position:absolute;top:0;right:50%;width:50%;height:24px;border-top:1px solid #cbd5e1 }
        .org-tree-node::after { right:auto;left:50%;border-left:1px solid #cbd5e1 }
        .org-tree-node:first-child::before,.org-tree-node:last-child::after { border:0 }
        .org-tree-node:last-child::before { border-right:1px solid #cbd5e1;border-radius:0 6px 0 0 }
        .org-tree-node:first-child::after { border-radius:6px 0 0 0 }
        .org-tree-node:only-child { padding-top:24px }
        .org-tree > .org-tree-node:only-child { padding-top:0 }
        .org-tree > .org-tree-node:only-child::before,.org-tree > .org-tree-node:only-child::after { display:none }
        .org-tree-children > .org-tree-node:only-child::before { display:none }
        .org-tree-children > .org-tree-node:only-child::after { display:block;border:0;border-left:1px solid #cbd5e1 }
        .org-tree-children::before { content:"";position:absolute;top:0;left:50%;height:24px;border-left:1px solid #cbd5e1 }
        .org-dept-card { width:252px;overflow:hidden;background:#fff;border:1px solid #dbe3e7;border-top:3px solid #0f766e;border-radius:8px;box-shadow:0 3px 12px rgba(31,41,55,.07) }
        .org-dept-header { display:flex;align-items:center;gap:10px;padding:12px;background:#f2f8f6;border-bottom:1px solid #e5eeeb }
        .org-dept-icon { display:flex;align-items:center;justify-content:center;width:34px;height:34px;flex:0 0 34px;border-radius:7px;background:#d9eee8;color:#0f766e;font-size:19px }
        .org-dept-heading { min-width:0;flex:1 }
        .org-dept-name { margin:0;font-size:14px;line-height:1.35;overflow-wrap:anywhere }
        .org-dept-open { padding:0;border:0;background:transparent;color:#173b39;font-family:inherit;font-size:14px;font-weight:700;line-height:1.35;text-align:left;cursor:pointer;overflow-wrap:anywhere }
        .org-dept-open:hover { color:#0f766e;text-decoration:underline;text-underline-offset:3px }
        .org-dept-code { display:block;margin-top:3px;color:#74827f;font-size:10px;line-height:1.2 }
        .org-dept-count { display:flex;align-items:baseline;gap:2px;padding:4px 7px;border-radius:6px;background:#fff;color:#0f766e;font-size:15px;font-weight:700;white-space:nowrap }
        .org-dept-count small { font-size:9px;font-weight:600 }
        .org-dept-manager { display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid #edf1f0 }
        .org-manager-label { flex-shrink:0;color:#75817f;font-size:10px }
        .org-manager-name { color:#344442;font-size:12px;font-weight:700;overflow-wrap:anywhere }
        .org-members { display:grid;gap:1px;max-height:190px;overflow-y:auto;padding:5px 8px }
        .org-member { display:flex;align-items:center;gap:8px;min-width:0;padding:5px 3px;border-bottom:1px solid #f0f3f2 }
        .org-member:last-child { border-bottom:0 }
        .org-avatar { display:flex;align-items:center;justify-content:center;width:26px;height:26px;flex:0 0 26px;border-radius:50%;color:#fff;font-weight:700;font-size:11px }
        .org-member-info { min-width:0;flex:1 }
        .org-member-name { color:#374151;font-size:11px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap }
        .org-member-role { display:flex;align-items:center;gap:5px;color:#7a8583;font-size:9px;overflow:hidden }
        .org-role-badge { flex-shrink:0;color:#fff;padding:1px 5px;border-radius:4px;font-size:8px;font-weight:700 }
        .org-concurrent { margin-top:1px;color:#b7791f;font-size:9px;overflow-wrap:anywhere }
        .org-members-empty { padding:12px;color:#9aa5a3;font-size:10px;text-align:center }
        .org-detail-dialog { width:min(520px,calc(100vw - 32px));max-height:min(80vh,720px);padding:0;border:1px solid #d5dfdc;border-radius:10px;box-shadow:0 20px 60px rgba(15,23,42,.22);color:#1f2937 }
        .org-detail-dialog::backdrop { background:rgba(15,23,42,.42) }
        .org-detail-header { display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px;background:#f2f8f6;border-bottom:1px solid #e5eeeb }
        .org-detail-eyebrow { margin:0 0 4px;color:#0f766e;font-size:10px;font-weight:700;text-transform:uppercase }
        .org-detail-title { margin:0;font-size:18px;line-height:1.35;overflow-wrap:anywhere }
        .org-detail-close { width:32px;height:32px;border:0;border-radius:6px;background:transparent;color:#64748b;font-size:20px;cursor:pointer }
        .org-detail-close:hover { background:#e5eeeb;color:#1f2937 }
        .org-detail-body { padding:16px 20px 20px;overflow:auto }
        .org-detail-description { margin:0 0 14px;color:#596664;font-size:13px;line-height:1.6;white-space:pre-wrap }
        .org-detail-manager { display:flex;align-items:center;gap:10px;padding:10px 12px;background:#f8faf9;border:1px solid #e5eeeb;border-radius:7px }
        .org-detail-manager-label { color:#74827f;font-size:11px }
        .org-detail-manager-name { color:#24423e;font-size:13px;font-weight:700 }
        .org-detail-members-title { margin:18px 0 8px;font-size:12px;font-weight:700;color:#4b5c59 }
        .org-detail-members { display:grid;gap:6px;margin:0;padding:0;list-style:none }
        .org-detail-member { display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:9px 10px;border:1px solid #e8eeec;border-radius:6px }
        .org-detail-member-name { color:#374151;font-size:12px;font-weight:700 }
        .org-detail-member-position,.org-detail-member-manager { color:#788481;font-size:10px;text-align:right }
        .org-detail-empty { margin:0;padding:12px;border-radius:6px;background:#f8faf9;color:#8a9693;font-size:11px;text-align:center }
        @media print {
          @page { size:landscape;margin:10mm }
          body * { visibility:hidden !important }
          .org-wrap,.org-wrap * { visibility:visible !important }
          .org-wrap { position:absolute;inset:0;width:max-content;max-width:none;padding:0 }
          .org-hero,.org-actions,.org-detail-dialog { display:none !important }
          .org-chart { width:max-content;overflow:visible;padding:0 }
          .org-tree,.org-tree-children { min-width:0 }
        }
        @media(max-width:640px){
            .org-hero{flex-direction:column;gap:10px;align-items:flex-start;padding:16px}
          .org-actions{align-items:flex-start;flex-direction:column}
          .org-action-buttons{width:100%}
          .org-action-btn{flex:1;justify-content:center}
          .org-wrap{padding:18px 10px}
          .org-chart{padding:16px 4px 24px}
          .org-tree-node{padding-left:8px;padding-right:8px}
          .org-dept-card{width:224px}
        }
    </style>
    <div class="org-wrap">
        <div class="org-hero">
            <h1>🏢 組織図</h1>
            ${req.session.isAdmin ? '<a href="/admin/departments" style="padding:8px 18px;background:rgba(255,255,255,.2);color:#fff;border-radius:8px;text-decoration:none;font-weight:600;font-size:13px">部署管理</a>' : ""}
        </div>
        <div class="org-actions">
            <div class="org-summary" id="org-summary">部署・社員の構造を表示しています</div>
            <div class="org-action-buttons">
                <button type="button" class="org-action-btn" id="org-export-png"><i class="fa-solid fa-image" aria-hidden="true"></i> PNG</button>
                <button type="button" class="org-action-btn" id="org-export-pdf"><i class="fa-solid fa-file-pdf" aria-hidden="true"></i> PDF</button>
            </div>
        </div>
        ${treeHtml}
    </div>`;

  const dialogHtml = `
    <dialog class="org-detail-dialog" id="org-detail-dialog" aria-labelledby="org-detail-title">
        <header class="org-detail-header">
            <div><p class="org-detail-eyebrow">Department</p><h2 class="org-detail-title" id="org-detail-title"></h2></div>
            <button type="button" class="org-detail-close" id="org-detail-close" aria-label="閉じる">×</button>
        </header>
        <div class="org-detail-body">
            <p class="org-detail-description" id="org-detail-description"></p>
            <div class="org-detail-manager"><span class="org-detail-manager-label">部門長</span><strong class="org-detail-manager-name" id="org-detail-manager"></strong></div>
            <h3 class="org-detail-members-title">所属メンバー</h3>
            <ul class="org-detail-members" id="org-detail-members"></ul>
        </div>
    </dialog>
    <script src="/organization-chart.js" defer><\/script>`;

  res.send(
    buildPageShell({
      title: "組織図",
      currentPath: "/organization",
      employee,
      isAdmin: req.session.isAdmin,
      role: req.session.orgRole || (req.session.isAdmin ? "admin" : "employee"),
    }) +
      content +
      dialogHtml +
      pageFooter(),
  );
});

// ─────────────────────────────────────────────────────────────
// GET /admin/departments - 部署管理（管理者）
// ─────────────────────────────────────────────────────────────
router.get("/admin/departments", requireAdmin, async (req, res) => {
  const employee = null;
  const depts = await Department.find().sort({ order: 1 }).lean();
  const employees = await Employee.find().lean();
  const empMap = Object.fromEntries(
    employees.map((e) => [e._id.toString(), e]),
  );
  const deptMap = Object.fromEntries(depts.map((d) => [d._id.toString(), d]));

  const rows = depts
    .map((d) => {
      const mgr = d.managerId ? empMap[d.managerId.toString()] : null;
      const parent = d.parentId ? deptMap[d.parentId.toString()] : null;
      return `<tr>
            <td>${d.name}</td>
            <td>${d.code || "—"}</td>
            <td>${parent ? parent.name : "（ルート）"}</td>
            <td>${mgr ? mgr.name : "—"}</td>
            <td>${d.isActive ? '<span style="color:#16a34a;font-weight:700">有効</span>' : '<span style="color:#94a3b8">無効</span>'}</td>
            <td>
                <button class="dept-edit-btn" onclick='editDept(${JSON.stringify(d)})'>編集</button>
                <button class="dept-del-btn" onclick="deleteDept('${d._id}','${d.name}')">削除</button>
            </td>
        </tr>`;
    })
    .join("");

  const empOptions = employees
    .map(
      (e) => `<option value="${e._id}">${e.name}（${e.department}）</option>`,
    )
    .join("");
  const deptOptions = [
    '<option value="">（なし・ルート）</option>',
    ...depts.map((d) => `<option value="${d._id}">${d.name}</option>`),
  ].join("");

  const content = `
    <style>
        .page-content { max-width:100% !important; }
        .dept-wrap { width:100%;max-width:100%;margin:0 auto;padding:24px 16px }
        .dept-hero { background:linear-gradient(135deg,#1e293b,#334155);color:#fff;border-radius:14px;padding:20px 28px;margin-bottom:24px;display:flex;justify-content:space-between;align-items:center }
        .dept-hero h1 { margin:0;font-size:20px }
        .dept-add-btn { padding:9px 20px;background:#0f6fff;color:#fff;border:none;border-radius:8px;cursor:pointer;font-weight:700;font-size:14px }
        table { width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.06) }
        th { background:#f8fafc;padding:11px 14px;text-align:left;font-size:13px;color:#64748b;border-bottom:1px solid #e2e8f0 }
        td { padding:11px 14px;font-size:13px;border-bottom:1px solid #f1f5f9 }
        .dept-edit-btn, .dept-del-btn { padding:5px 12px;border-radius:6px;cursor:pointer;font-size:12px;border:none;font-weight:600 }
        .dept-edit-btn { background:#f1f5f9;color:#374151;margin-right:4px }
        .dept-del-btn { background:#fee2e2;color:#b91c1c }
        .dept-modal { position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10000;display:flex;align-items:center;justify-content:center }
        .dept-modal-box { background:#fff;border-radius:14px;width:min(480px,95vw);overflow:hidden }
        .dept-modal-header { background:#1e293b;color:#fff;padding:16px 20px;font-weight:700;display:flex;justify-content:space-between }
        .dept-modal-body { padding:24px;display:flex;flex-direction:column;gap:14px }
        .dept-label { font-size:13px;font-weight:600;color:#374151;display:flex;flex-direction:column;gap:4px }
        .dept-input { padding:9px 12px;border:1px solid #e2e8f0;border-radius:8px;font-size:14px }
        .dept-modal-footer { display:flex;gap:10px;justify-content:flex-end;padding:0 24px 20px }
        .dept-save-btn { padding:9px 22px;background:#0f6fff;color:#fff;border:none;border-radius:8px;cursor:pointer;font-weight:700 }
        .dept-cancel-btn { padding:9px 18px;background:#f1f5f9;border:none;border-radius:8px;cursor:pointer }
        @media(max-width:640px){
            .dept-hero{flex-direction:column;gap:10px;align-items:flex-start;padding:16px}
            .dept-wrap{padding:16px 10px}
            .tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
            table{min-width:560px}
        }
    </style>
    <div class="dept-wrap">
        <div class="dept-hero">
            <h1>🏢 部署管理</h1>
            <div style="display:flex;gap:8px">
                <a href="/organization" style="padding:8px 16px;background:rgba(255,255,255,.15);color:#fff;border-radius:8px;text-decoration:none;font-size:13px">組織図を見る</a>
                <button class="dept-add-btn" onclick="openModal(null)">＋ 部署追加</button>
            </div>
        </div>
        <div class="tbl-wrap">
        <table>
            <thead><tr><th>部署名</th><th>コード</th><th>親部署</th><th>部門長</th><th>状態</th><th>操作</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:24px">部署がありません</td></tr>'}</tbody>
        </table>
        </div>

        <div class="dept-modal" id="deptModal" style="display:none">
            <div class="dept-modal-box">
                <div class="dept-modal-header">
                    <span id="modalTitle">部署追加</span>
                    <button onclick="closeModal()" style="background:none;border:none;color:#fff;font-size:20px;cursor:pointer">×</button>
                </div>
                <form class="dept-modal-body" onsubmit="saveDept(event)">
                    <input type="hidden" id="deptId">
                    <label class="dept-label">部署名 <input type="text" id="deptName" class="dept-input" required></label>
                    <label class="dept-label">部署コード <input type="text" id="deptCode" class="dept-input" placeholder="例: DEV, HR"></label>
                    <label class="dept-label">親部署
                        <select id="deptParent" class="dept-input">${deptOptions}</select>
                    </label>
                    <label class="dept-label">部門長
                        <select id="deptManager" class="dept-input"><option value="">（未設定）</option>${empOptions}</select>
                    </label>
                    <label class="dept-label">説明 <input type="text" id="deptDesc" class="dept-input"></label>
                    <label class="dept-label" style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" id="deptActive" checked> 有効</label>
                </form>
                <div class="dept-modal-footer">
                    <button class="dept-save-btn" onclick="saveDept(event)">保存</button>
                    <button class="dept-cancel-btn" onclick="closeModal()">キャンセル</button>
                </div>
            </div>
        </div>
    </div>
    <script>
    function openModal(dept) {
        document.getElementById('modalTitle').textContent = dept ? '部署編集' : '部署追加';
        document.getElementById('deptId').value      = dept ? dept._id : '';
        document.getElementById('deptName').value    = dept ? dept.name : '';
        document.getElementById('deptCode').value    = dept ? (dept.code||'') : '';
        document.getElementById('deptParent').value  = dept && dept.parentId ? dept.parentId : '';
        document.getElementById('deptManager').value = dept && dept.managerId ? dept.managerId : '';
        document.getElementById('deptDesc').value    = dept ? (dept.description||'') : '';
        document.getElementById('deptActive').checked = dept ? dept.isActive : true;
        document.getElementById('deptModal').style.display = 'flex';
    }
    function editDept(dept) { openModal(dept); }
    function closeModal() { document.getElementById('deptModal').style.display = 'none'; }

    async function saveDept(e) {
        if (e) e.preventDefault();
        const id = document.getElementById('deptId').value;
        const body = {
            name:        document.getElementById('deptName').value,
            code:        document.getElementById('deptCode').value,
            parentId:    document.getElementById('deptParent').value || null,
            managerId:   document.getElementById('deptManager').value || null,
            description: document.getElementById('deptDesc').value,
            isActive:    document.getElementById('deptActive').checked
        };
        const url    = id ? '/admin/departments/api/' + id : '/admin/departments/api';
        const method = id ? 'PUT' : 'POST';
        const r = await fetch(url, { method, headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
        const d = await r.json();
        if (d.ok) location.reload(); else alert('エラー: ' + (d.error || ''));
    }

    async function deleteDept(id, name) {
        if (!confirm('部署「' + name + '」を削除しますか？')) return;
        const r = await fetch('/admin/departments/api/' + id, { method: 'DELETE' });
        const d = await r.json();
        if (d.ok) location.reload(); else alert('エラー: ' + (d.error || ''));
    }

    document.getElementById('deptModal').addEventListener('click', function(e) {
        if (e.target === this) closeModal();
    });
    </script>`;

  res.send(
    buildPageShell({
      title: "部署管理",
      currentPath: "/admin/departments",
      employee,
      isAdmin: true,
      role: req.session.orgRole || "admin",
    }) +
      content +
      pageFooter(),
  );
});

// ─────────────────────────────────────────────────────────────
// Department CRUD API
// ─────────────────────────────────────────────────────────────
router.post("/admin/departments/api", requireAdmin, async (req, res) => {
  try {
    const { name, code, parentId, managerId, description, isActive } = req.body;
    if (!name) return res.status(400).json({ error: "部署名は必須です" });
    const dept = await Department.create({
      name,
      code,
      parentId: parentId || null,
      managerId: managerId || null,
      description,
      isActive: isActive !== false,
      order: Date.now(),
    });
    res.json({ ok: true, dept });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put("/admin/departments/api/:id", requireAdmin, async (req, res) => {
  try {
    const { name, code, parentId, managerId, description, isActive } = req.body;
    await Department.findByIdAndUpdate(req.params.id, {
      name,
      code,
      parentId: parentId || null,
      managerId: managerId || null,
      description,
      isActive,
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete("/admin/departments/api/:id", requireAdmin, async (req, res) => {
  try {
    await Department.findByIdAndDelete(req.params.id);
    // 子部署のparentIdをnullにリセット
    await Department.updateMany(
      { parentId: req.params.id },
      { $set: { parentId: null } },
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /admin/organization/roles - 社員ロール・人事異動管理
// ─────────────────────────────────────────────────────────────
router.get("/admin/organization/roles", requireAdmin, async (req, res) => {
  const employee = null;
  const employees = await Employee.find().lean();
  const users = await User.find().lean();
  const depts = await Department.find({ isActive: true }).lean();
  const userMap = Object.fromEntries(users.map((u) => [u._id.toString(), u]));

  const ROLE_LABEL = {
    admin: "管理者",
    manager: "部門長",
    team_leader: "チームリーダー",
    employee: "社員",
  };
  const ROLE_COLOR = {
    admin: "#7c3aed",
    manager: "#0f6fff",
    team_leader: "#0891b2",
    employee: "#64748b",
  };
  const ROLE_ICON = {
    admin: "🔴",
    manager: "🔵",
    team_leader: "🟢",
    employee: "⚪",
  };
  const AVT_COLORS = [
    "#6366f1",
    "#8b5cf6",
    "#ec4899",
    "#0ea5e9",
    "#10b981",
    "#f59e0b",
    "#ef4444",
    "#0891b2",
  ];
  const deptOptions = depts
    .map((d) => `<option value="${d._id}">${d.name}</option>`)
    .join("");
  const empOptions = employees
    .map((e) => `<option value="${e._id}">${e.name}</option>`)
    .join("");

  const rows = employees
    .map((emp) => {
      const role = emp.orgRole || "employee";
      const user = userMap[emp.userId?.toString()] || {};
      const reportsToEmp = emp.reportsTo
        ? employees.find((e) => e._id.toString() === emp.reportsTo.toString())
        : null;
      const avtColor =
        AVT_COLORS[(emp.name || "").charCodeAt(0) % AVT_COLORS.length];
      const initials = (emp.name || "?").charAt(0);
      const searchText = [
        emp.name,
        emp.department,
        emp.position,
        ROLE_LABEL[role],
      ]
        .join(" ")
        .toLowerCase();
      const modalData = JSON.stringify({
        id: emp._id,
        name: emp.name,
        orgRole: emp.orgRole || "employee",
        departmentId: emp.departmentId || "",
        reportsTo: emp.reportsTo || "",
        concurrentDepts: emp.concurrentDepts || [],
      });
      return `<tr data-role="${role}" data-text="${searchText}">
            <td>
                <div class="rm-emp-cell">
                    <div class="rm-avatar" style="background:${avtColor}">${initials}</div>
                    <div>
                        <div class="rm-emp-name">${emp.name}</div>
                        <div class="rm-emp-id">${emp.employeeId || ""}</div>
                    </div>
                </div>
            </td>
            <td>${emp.department || "—"}</td>
            <td>${emp.position || "—"}</td>
            <td><span class="rm-role-badge" style="background:${ROLE_COLOR[role]}22;color:${ROLE_COLOR[role]}">${ROLE_ICON[role]} ${ROLE_LABEL[role] || role}</span></td>
            <td>${reportsToEmp ? reportsToEmp.name : "—"}</td>
            <td style="font-size:12px;color:#64748b">${emp.concurrentDepts && emp.concurrentDepts.length ? emp.concurrentDepts.join("、") : "—"}</td>
            <td><button class="rm-edit-btn" onclick='openModal(${modalData})'>✏️ 編集</button></td>
        </tr>`;
    })
    .join("");

  const content = `
    <style>
        .rm-wrap { max-width:1400px;margin:0 auto;padding:24px 20px }

        /* ── ヒーロー ── */
        .rm-hero {
            background:linear-gradient(135deg,#2e1065,#4c1d95,#6d28d9);
            color:#fff;border-radius:16px;padding:24px 32px;margin-bottom:24px;
            display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;
        }
        .rm-hero h1 { margin:0;font-size:22px;font-weight:800 }
        .rm-hero p  { margin:5px 0 0;font-size:13px;opacity:.75 }
        .rm-stat { display:flex;gap:20px;flex-wrap:wrap }
        .rm-stat-item { text-align:center }
        .rm-stat-val { font-size:28px;font-weight:800;line-height:1 }
        .rm-stat-lbl { font-size:11px;opacity:.7;margin-top:2px }

        /* ── フィルター・検索バー ── */
        .rm-toolbar {
            display:flex;gap:10px;align-items:center;flex-wrap:wrap;
            background:#fff;border:1px solid #e2e8f0;border-radius:12px;
            padding:14px 18px;margin-bottom:18px;box-shadow:0 1px 3px rgba(0,0,0,.04);
        }
        .rm-search { flex:1;min-width:200px;padding:9px 14px;border:1.5px solid #e2e8f0;border-radius:8px;font-size:13px;outline:none }
        .rm-search:focus { border-color:#7c3aed }
        .rm-filter-btn {
            padding:8px 16px;border:1.5px solid #e2e8f0;border-radius:8px;
            font-size:12px;font-weight:700;cursor:pointer;background:#fff;color:#475569;
            transition:all .15s;white-space:nowrap;
        }
        .rm-filter-btn.on { background:#7c3aed;color:#fff;border-color:#7c3aed }

        /* ── テーブル ── */
        .rm-table-wrap { background:#fff;border:1px solid #e2e8f0;border-radius:14px;overflow-x:auto;-webkit-overflow-scrolling:touch;box-shadow:0 1px 4px rgba(0,0,0,.05) }
        .rm-table { width:100%;border-collapse:collapse;min-width:600px }
        .rm-table thead th {
            background:#fafbff;padding:12px 16px;text-align:left;
            font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;
            letter-spacing:.05em;border-bottom:1px solid #e2e8f0;white-space:nowrap;
        }
        .rm-table tbody tr { transition:background .1s;cursor:default }
        .rm-table tbody tr:hover { background:#f8f5ff }
        .rm-table tbody tr.rm-hidden { display:none }
        .rm-table td { padding:13px 16px;font-size:13px;border-bottom:1px solid #f1f5f9;vertical-align:middle }
        .rm-table tr:last-child td { border-bottom:none }

        /* ── アバター ── */
        .rm-avatar {
            width:36px;height:36px;border-radius:10px;color:#fff;font-weight:700;font-size:14px;
            display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;
        }
        .rm-emp-cell { display:flex;align-items:center;gap:10px }
        .rm-emp-name { font-weight:700;color:#1e293b;font-size:13px }
        .rm-emp-id   { font-size:11px;color:#94a3b8 }

        /* ── ロールバッジ ── */
        .rm-role-badge {
            display:inline-flex;align-items:center;gap:5px;
            padding:4px 12px;border-radius:20px;font-size:12px;font-weight:700;
        }

        /* ── 編集ボタン ── */
        .rm-edit-btn {
            display:inline-flex;align-items:center;gap:5px;
            padding:7px 16px;border-radius:8px;cursor:pointer;font-size:12px;
            border:1.5px solid #e2e8f0;font-weight:600;background:#fff;color:#374151;
            transition:all .15s;
        }
        .rm-edit-btn:hover { background:#f5f3ff;border-color:#7c3aed;color:#7c3aed }

        /* ── モーダル ── */
        .rm-modal { position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px }
        .rm-modal-box { background:#fff;border-radius:16px;width:min(520px,100%);overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.25);animation:modalIn .2s ease }
        @keyframes modalIn { from{opacity:0;transform:scale(.97) translateY(8px)} to{opacity:1;transform:none} }
        .rm-modal-head { background:linear-gradient(135deg,#2e1065,#7c3aed);color:#fff;padding:18px 24px;display:flex;justify-content:space-between;align-items:center }
        .rm-modal-head h2 { margin:0;font-size:16px }
        .rm-modal-body { padding:24px;display:flex;flex-direction:column;gap:16px }
        .rm-modal-foot { display:flex;gap:10px;justify-content:flex-end;padding:0 24px 22px }
        .rm-field { display:flex;flex-direction:column;gap:5px }
        .rm-field-label { font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:.04em }
        .rm-field select, .rm-field input {
            padding:10px 14px;border:1.5px solid #e2e8f0;border-radius:9px;font-size:14px;outline:none;transition:border .15s;
        }
        .rm-field select:focus, .rm-field input:focus { border-color:#7c3aed }
        .rm-field-row { display:grid;grid-template-columns:1fr 1fr;gap:14px }
        .rm-btn-save { padding:10px 26px;background:linear-gradient(135deg,#4c1d95,#7c3aed);color:#fff;border:none;border-radius:9px;cursor:pointer;font-weight:700;font-size:14px }
        .rm-btn-save:hover { opacity:.9 }
        .rm-btn-cancel { padding:10px 20px;background:#f1f5f9;border:none;border-radius:9px;cursor:pointer;font-size:14px;color:#475569 }
        .rm-toast { position:fixed;bottom:28px;left:50%;transform:translateX(-50%);background:#1e1b4b;color:#fff;padding:11px 22px;border-radius:10px;font-size:13px;font-weight:600;z-index:20000;animation:toastIn .3s ease;pointer-events:none }
        @keyframes toastIn { from{opacity:0;transform:translateX(-50%) translateY(10px)} to{opacity:1;transform:translateX(-50%) translateY(0)} }
        @media(max-width:640px){
          .rm-wrap{padding:12px 8px}
          .rm-hero{padding:16px 18px}
          .rm-hero h1{font-size:17px}
          .rm-stat{gap:10px;flex-wrap:wrap}
          .rm-toolbar{flex-direction:column;align-items:stretch;gap:8px}
          .rm-search{width:100%;box-sizing:border-box}
          .rm-filter-row{flex-wrap:wrap;gap:6px}
          .rm-field-row{grid-template-columns:1fr}
        }
    </style>

    <div class="rm-wrap">

        <!-- ヒーロー -->
        <div class="rm-hero">
            <div>
                <h1>👥 社員ロール・人事異動管理</h1>
                <p>社員のロール・所属部署・上司・兼務を一括管理します</p>
            </div>
            <div class="rm-stat">
                <div class="rm-stat-item">
                    <div class="rm-stat-val">${employees.length}</div>
                    <div class="rm-stat-lbl">総社員数</div>
                </div>
                <div class="rm-stat-item">
                    <div class="rm-stat-val">${employees.filter((e) => (e.orgRole || "employee") === "admin").length}</div>
                    <div class="rm-stat-lbl">管理者</div>
                </div>
                <div class="rm-stat-item">
                    <div class="rm-stat-val">${employees.filter((e) => (e.orgRole || "employee") === "manager").length}</div>
                    <div class="rm-stat-lbl">部門長</div>
                </div>
                <div class="rm-stat-item">
                    <div class="rm-stat-val">${depts.length}</div>
                    <div class="rm-stat-lbl">部署数</div>
                </div>
            </div>
        </div>

        <!-- ツールバー -->
        <div class="rm-toolbar">
            <input class="rm-search" type="text" id="rmSearch" placeholder="🔍 氏名・部署・役職で絞り込み…" oninput="filterRows()">
            <div style="display:flex;gap:6px;flex-wrap:wrap" id="roleFilterBtns">
                <button class="rm-filter-btn on" onclick="setRoleFilter('',this)">すべて</button>
                <button class="rm-filter-btn" onclick="setRoleFilter('admin',this)">🔴 管理者</button>
                <button class="rm-filter-btn" onclick="setRoleFilter('manager',this)">🔵 部門長</button>
                <button class="rm-filter-btn" onclick="setRoleFilter('team_leader',this)">🟢 チームリーダー</button>
                <button class="rm-filter-btn" onclick="setRoleFilter('employee',this)">⚪ 社員</button>
            </div>
            <span id="rmCount" style="font-size:12px;color:#64748b;margin-left:auto;white-space:nowrap">${employees.length}名表示中</span>
        </div>

        <!-- テーブル -->
        <div class="rm-table-wrap">
            <table class="rm-table" id="rmTable">
                <thead>
                    <tr>
                        <th style="min-width:200px">社員</th>
                        <th style="min-width:130px">部署</th>
                        <th style="min-width:120px">役職</th>
                        <th style="min-width:140px">ロール</th>
                        <th style="min-width:130px">直属の上司</th>
                        <th style="min-width:150px">兼務部署</th>
                        <th style="min-width:80px">操作</th>
                    </tr>
                </thead>
                <tbody>${rows || '<tr><td colspan="7" style="text-align:center;color:#94a3b8;padding:32px">社員がいません</td></tr>'}</tbody>
            </table>
        </div>

        <!-- モーダル -->
        <div class="rm-modal" id="rmModal" style="display:none">
            <div class="rm-modal-box">
                <div class="rm-modal-head">
                    <h2 id="rmModalTitle">ロール・所属変更</h2>
                    <button onclick="closeModal()" style="background:none;border:none;color:#fff;font-size:22px;cursor:pointer;line-height:1">×</button>
                </div>
                <div class="rm-modal-body">
                    <input type="hidden" id="rmEmpId">
                    <div class="rm-field-row">
                        <div class="rm-field">
                            <div class="rm-field-label">ロール</div>
                            <select id="rmRole">
                                <option value="employee">⚪ 社員</option>
                                <option value="team_leader">🟢 チームリーダー</option>
                                <option value="manager">🔵 部門長</option>
                                <option value="admin">🔴 管理者</option>
                            </select>
                        </div>
                        <div class="rm-field">
                            <div class="rm-field-label">所属部署</div>
                            <select id="rmDept"><option value="">（未設定）</option>${deptOptions}</select>
                        </div>
                    </div>
                    <div class="rm-field">
                        <div class="rm-field-label">直属の上司</div>
                        <select id="rmReportsTo"><option value="">（未設定）</option>${empOptions}</select>
                    </div>
                    <div class="rm-field">
                        <div class="rm-field-label">兼務部署名（カンマ区切り）</div>
                        <input type="text" id="rmConcurrent" placeholder="例: 営業部, マーケティング部">
                    </div>
                </div>
                <div class="rm-modal-foot">
                    <button class="rm-btn-cancel" onclick="closeModal()">キャンセル</button>
                    <button class="rm-btn-save" onclick="saveRole()">💾 保存する</button>
                </div>
            </div>
        </div>
    </div>

    <script>
    const ROLE_LABEL = { admin:'管理者', manager:'部門長', team_leader:'チームリーダー', employee:'社員' };
    const ROLE_COLOR = { admin:'#7c3aed', manager:'#0f6fff', team_leader:'#0891b2', employee:'#64748b' };
    let roleFilter = '';

    function setRoleFilter(role, btn) {
        roleFilter = role;
        document.querySelectorAll('#roleFilterBtns .rm-filter-btn').forEach(b => b.classList.remove('on'));
        btn.classList.add('on');
        filterRows();
    }

    function filterRows() {
        const q = document.getElementById('rmSearch').value.toLowerCase();
        const rows = document.querySelectorAll('#rmTable tbody tr[data-role]');
        let visible = 0;
        rows.forEach(tr => {
            const text = tr.dataset.text || '';
            const role = tr.dataset.role || '';
            const matchQ = !q || text.includes(q);
            const matchR = !roleFilter || role === roleFilter;
            if (matchQ && matchR) { tr.classList.remove('rm-hidden'); visible++; }
            else tr.classList.add('rm-hidden');
        });
        document.getElementById('rmCount').textContent = visible + '名表示中';
    }

    function openModal(data) {
        document.getElementById('rmEmpId').value = data.id;
        document.getElementById('rmModalTitle').textContent = '✏️ ' + data.name + ' のロール変更';
        document.getElementById('rmRole').value = data.orgRole || 'employee';
        document.getElementById('rmDept').value = data.departmentId || '';
        document.getElementById('rmReportsTo').value = data.reportsTo || '';
        document.getElementById('rmConcurrent').value = (data.concurrentDepts || []).join(', ');
        document.getElementById('rmModal').style.display = 'flex';
    }
    function closeModal() { document.getElementById('rmModal').style.display = 'none'; }

    async function saveRole() {
        const id = document.getElementById('rmEmpId').value;
        const body = {
            orgRole:        document.getElementById('rmRole').value,
            departmentId:   document.getElementById('rmDept').value || null,
            reportsTo:      document.getElementById('rmReportsTo').value || null,
            concurrentDepts: document.getElementById('rmConcurrent').value.split(',').map(s=>s.trim()).filter(Boolean)
        };
        const saveBtn = document.querySelector('.rm-btn-save');
        saveBtn.disabled = true; saveBtn.textContent = '保存中…';
        try {
            const r = await fetch('/admin/organization/api/employee/' + id, {
                method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
            });
            const d = await r.json();
            if (d.ok) {
                showToast('✅ 保存しました');
                setTimeout(() => location.reload(), 800);
            } else {
                alert('エラー: ' + (d.error || '保存に失敗しました'));
                saveBtn.disabled = false; saveBtn.textContent = '💾 保存する';
            }
        } catch(e) {
            alert('エラー: ' + e.message);
            saveBtn.disabled = false; saveBtn.textContent = '💾 保存する';
        }
    }

    function showToast(msg) {
        const t = document.createElement('div');
        t.className = 'rm-toast'; t.textContent = msg;
        document.body.appendChild(t);
        setTimeout(() => t.remove(), 2200);
    }

    document.getElementById('rmModal').addEventListener('click', e => { if(e.target === document.getElementById('rmModal')) closeModal(); });
    </script>`;

  res.send(
    buildPageShell({
      title: "ロール・人事異動管理",
      currentPath: "/admin/organization/roles",
      employee,
      isAdmin: true,
      role: req.session.orgRole || "admin",
    }) +
      content +
      pageFooter(),
  );
});

// ─────────────────────────────────────────────────────────────
// PUT /admin/organization/api/employee/:id - 社員ロール・所属更新
// ─────────────────────────────────────────────────────────────
router.put(
  "/admin/organization/api/employee/:id",
  requireAdmin,
  async (req, res) => {
    try {
      const { orgRole, departmentId, reportsTo, concurrentDepts } = req.body;
      const emp = await Employee.findByIdAndUpdate(
        req.params.id,
        {
          orgRole,
          departmentId: departmentId || null,
          reportsTo: reportsTo || null,
          concurrentDepts: concurrentDepts || [],
        },
        { new: true },
      );
      if (!emp) return res.status(404).json({ error: "社員が見つかりません" });

      // Userモデルのroleも同期
      const VALID = ["admin", "manager", "team_leader", "employee"];
      if (orgRole && VALID.includes(orgRole)) {
        await User.findByIdAndUpdate(emp.userId, {
          role: orgRole,
          isAdmin: orgRole === "admin",
        });
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  },
);

// ─────────────────────────────────────────────────────────────
// GET /api/organization/tree - 組織ツリーJSONAPI
// ─────────────────────────────────────────────────────────────
router.get("/api/organization/tree", requireLogin, async (req, res) => {
  try {
    const depts = await Department.find({ isActive: true }).lean();
    const employees = await Employee.find().lean();
    const deptMap = Object.fromEntries(
      depts.map((d) => [d._id.toString(), { ...d, children: [], members: [] }]),
    );
    const roots = [];
    for (const d of depts) {
      if (d.parentId && deptMap[d.parentId.toString()]) {
        deptMap[d.parentId.toString()].children.push(deptMap[d._id.toString()]);
      } else {
        roots.push(deptMap[d._id.toString()]);
      }
    }
    for (const emp of employees) {
      const key = emp.departmentId?.toString();
      if (key && deptMap[key])
        deptMap[key].members.push({
          name: emp.name,
          position: emp.position,
          orgRole: emp.orgRole,
        });
    }
    res.json({ tree: roots });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
