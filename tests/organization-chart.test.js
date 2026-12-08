"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const router = require("../routes/organization");
const { Department, Employee } = require("../models");

test("organization chart renders connected department hierarchy and members", async () => {
  const departmentRecords = [
    {
      _id: "dept-root",
      name: "経営部",
      code: "HQ",
      parentId: null,
      managerId: "employee-manager",
      order: 0,
    },
    {
      _id: "dept-child",
      name: "開発部",
      code: "DEV",
      parentId: "dept-root",
      managerId: null,
      order: 1,
    },
  ];
  const employeeRecords = [
    {
      _id: "employee-manager",
      userId: "user-manager",
      name: "佐藤",
      position: "代表",
      departmentId: "dept-root",
      orgRole: "manager",
    },
    {
      _id: "employee-member",
      userId: "user-member",
      name: "<script>alert(1)</script>",
      position: "開発担当",
      departmentId: "dept-child",
      orgRole: "team_leader",
    },
  ];
  const originalDepartmentFind = Department.find;
  const originalEmployeeFind = Employee.find;
  const originalEmployeeFindOne = Employee.findOne;

  Department.find = () => ({
    sort() {
      return this;
    },
    lean: async () => departmentRecords,
  });
  Employee.find = () => ({ lean: async () => employeeRecords });
  Employee.findOne = () => ({ lean: async () => employeeRecords[0] });

  try {
    const route = router.stack.find(
      (layer) => layer.route?.path === "/organization",
    );
    assert.ok(route, "organization route should exist");
    const handler = route.route.stack.at(-1).handle;
    let html = "";

    await handler(
      {
        session: { userId: "user-manager", isAdmin: false, orgRole: "manager" },
      },
      {
        send(content) {
          html = content;
        },
      },
    );

    assert.match(html, /class="org-chart"/);
    assert.match(html, /class="org-tree-children"/);
    assert.match(html, /id="org-export-png"/);
    assert.match(html, /id="org-export-pdf"/);
    assert.match(html, /id="org-detail-dialog"/);
    assert.match(html, /src="\/organization-chart\.js"/);
    assert.match(html, /経営部/);
    assert.match(html, /開発部/);
    assert.match(html, /部門長/);
    assert.match(html, /開発担当/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  } finally {
    Department.find = originalDepartmentFind;
    Employee.find = originalEmployeeFind;
    Employee.findOne = originalEmployeeFindOne;
  }
});

test("organization chart API returns department and reporting relationships", async () => {
  const departmentRecords = [
    {
      _id: "dept-root",
      name: "経営部",
      parentId: null,
      managerId: "employee-manager",
    },
    {
      _id: "dept-child",
      name: "開発部",
      parentId: "dept-root",
      managerId: null,
    },
  ];
  const employeeRecords = [
    {
      _id: "employee-manager",
      name: "佐藤",
      departmentId: "dept-root",
      reportsTo: null,
    },
    {
      _id: "employee-member",
      name: "山田",
      departmentId: "dept-child",
      reportsTo: "employee-manager",
    },
  ];
  const originalDepartmentFind = Department.find;
  const originalEmployeeFind = Employee.find;
  Department.find = () => ({
    sort() {
      return this;
    },
    lean: async () => departmentRecords,
  });
  Employee.find = () => ({ lean: async () => employeeRecords });

  try {
    const route = router.stack.find(
      (layer) => layer.route?.path === "/organization/api",
    );
    assert.ok(route, "organization chart API should exist");
    const handler = route.route.stack.at(-1).handle;
    let responseBody;

    await handler(
      { session: { userId: "user-manager" } },
      {
        json(body) {
          responseBody = body;
        },
      },
    );

    assert.equal(responseBody.ok, true);
    assert.equal(responseBody.departmentCount, 2);
    assert.equal(responseBody.employeeCount, 2);
    assert.equal(responseBody.roots[0].children[0].id, "dept-child");
    assert.equal(responseBody.roots[0].manager.name, "佐藤");
    assert.deepEqual(responseBody.relationships, [
      { from: "employee-manager", to: "dept-root", type: "manager" },
      { from: "dept-root", to: "dept-child", type: "department" },
      {
        from: "employee-manager",
        to: "employee-member",
        type: "reportsTo",
      },
    ]);
  } finally {
    Department.find = originalDepartmentFind;
    Employee.find = originalEmployeeFind;
  }
});

test("organization chart API promotes cyclic departments to a safe tree root", async () => {
  const departmentRecords = [
    { _id: "dept-a", name: "部署A", parentId: "dept-b" },
    { _id: "dept-b", name: "部署B", parentId: "dept-a" },
  ];
  const originalDepartmentFind = Department.find;
  const originalEmployeeFind = Employee.find;
  Department.find = () => ({
    sort() {
      return this;
    },
    lean: async () => departmentRecords,
  });
  Employee.find = () => ({ lean: async () => [] });

  try {
    const route = router.stack.find(
      (layer) => layer.route?.path === "/organization/api",
    );
    const handler = route.route.stack.at(-1).handle;
    let responseBody;

    await handler(
      { session: { userId: "user-manager" } },
      {
        json(body) {
          responseBody = body;
        },
      },
    );

    assert.equal(responseBody.roots.length, 1);
    assert.equal(responseBody.roots[0].id, "dept-a");
    assert.equal(responseBody.roots[0].children[0].id, "dept-b");
    assert.deepEqual(responseBody.roots[0].children[0].children, []);
  } finally {
    Department.find = originalDepartmentFind;
    Employee.find = originalEmployeeFind;
  }
});
