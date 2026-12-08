"use strict";

(() => {
  let chartDataPromise;
  const dialog = document.getElementById("org-detail-dialog");

  function escapeXml(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&apos;",
        })[character],
    );
  }

  async function getChartData() {
    if (!chartDataPromise) {
      chartDataPromise = fetch("/organization/api")
        .then((response) => {
          if (!response.ok) throw new Error("組織図を取得できませんでした");
          return response.json();
        })
        .then((data) => {
          if (!data.ok)
            throw new Error(data.error || "組織図を取得できませんでした");
          document.getElementById("org-summary").textContent =
            `${data.departmentCount}部署 · ${data.employeeCount}名`;
          return data;
        })
        .catch((error) => {
          chartDataPromise = null;
          throw error;
        });
    }
    return chartDataPromise;
  }

  function flattenDepartments(departments, result = []) {
    departments.forEach((department) => {
      result.push(department);
      flattenDepartments(department.children || [], result);
    });
    return result;
  }

  function addDetailMember(list, member, employeeMap) {
    const item = document.createElement("li");
    item.className = "org-detail-member";
    const identity = document.createElement("div");
    const name = document.createElement("div");
    name.className = "org-detail-member-name";
    name.textContent = member.name;
    const position = document.createElement("div");
    position.className = "org-detail-member-position";
    position.textContent = [member.position, member.orgRole]
      .filter(Boolean)
      .join(" · ");
    identity.append(name, position);
    const manager = document.createElement("span");
    manager.className = "org-detail-member-manager";
    manager.textContent = member.reportsTo
      ? `上長: ${employeeMap.get(member.reportsTo)?.name || "不明"}`
      : "上長未設定";
    item.append(identity, manager);
    list.append(item);
  }

  async function showDepartment(departmentId) {
    try {
      const data = await getChartData();
      const department = flattenDepartments(data.roots).find(
        (item) => item.id === departmentId,
      );
      if (!department) return;
      const employeeMap = new Map(
        data.employees.map((employee) => [employee.id, employee]),
      );
      document.getElementById("org-detail-title").textContent = department.name;
      document.getElementById("org-detail-description").textContent =
        department.description || "説明は登録されていません。";
      document.getElementById("org-detail-manager").textContent =
        department.manager?.name || "未設定";
      const list = document.getElementById("org-detail-members");
      list.replaceChildren();
      if (department.members.length) {
        department.members.forEach((member) =>
          addDetailMember(list, member, employeeMap),
        );
      } else {
        const empty = document.createElement("li");
        empty.className = "org-detail-empty";
        empty.textContent = "所属メンバーはいません。";
        list.append(empty);
      }
      dialog.showModal();
    } catch (error) {
      console.error(error);
      alert(error.message);
    }
  }

  function measureDepartment(department) {
    const memberRows = Math.min(department.members.length, 4);
    department.cardWidth = 252;
    department.cardHeight =
      75 +
      (department.manager ? 21 : 0) +
      Math.max(20, memberRows * 19) +
      (department.members.length > 4 ? 15 : 0);
    department.children.forEach(measureDepartment);
    const childrenWidth =
      department.children.reduce((sum, child) => sum + child.treeWidth, 0) +
      Math.max(0, department.children.length - 1) * 28;
    department.treeWidth = Math.max(department.cardWidth, childrenWidth);
    department.treeHeight =
      department.cardHeight +
      (department.children.length
        ? 58 + Math.max(...department.children.map((child) => child.treeHeight))
        : 0);
  }

  function drawDepartment(department, x, y, output) {
    const cardX = x + (department.treeWidth - department.cardWidth) / 2;
    const centerX = cardX + department.cardWidth / 2;
    if (department.children.length) {
      const childTotalWidth =
        department.children.reduce((sum, child) => sum + child.treeWidth, 0) +
        (department.children.length - 1) * 28;
      let childX = x + (department.treeWidth - childTotalWidth) / 2;
      const connectorY = y + department.cardHeight + 28;
      const childCenters = department.children.map(
        (child) => childX + child.treeWidth / 2,
      );
      output.push(
        `<path d="M ${centerX} ${y + department.cardHeight} V ${connectorY}${childCenters.length > 1 ? ` M ${childCenters[0]} ${connectorY} H ${childCenters[childCenters.length - 1]}` : ""}" fill="none" stroke="#9aaca7" stroke-width="1.5"/>`,
      );
      for (const child of department.children) {
        output.push(
          `<path d="M ${childX + child.treeWidth / 2} ${connectorY} V ${y + department.cardHeight + 58}" fill="none" stroke="#9aaca7" stroke-width="1.5"/>`,
        );
        drawDepartment(child, childX, y + department.cardHeight + 58, output);
        childX += child.treeWidth + 28;
      }
    }

    output.push(
      `<g><rect x="${cardX}" y="${y}" width="${department.cardWidth}" height="${department.cardHeight}" rx="8" fill="#fff" stroke="#d5dfdc"/><path d="M ${cardX + 8} ${y} H ${cardX + department.cardWidth - 8}" stroke="#0f766e" stroke-width="4" stroke-linecap="round"/><text x="${cardX + 14}" y="${y + 28}" font-size="15" font-weight="700" fill="#173b39">${escapeXml(department.name)}</text><text x="${cardX + department.cardWidth - 14}" y="${y + 27}" text-anchor="end" font-size="12" font-weight="700" fill="#0f766e">${department.members.length}名</text>`,
    );
    let lineY = y + 49;
    if (department.manager) {
      output.push(
        `<text x="${cardX + 14}" y="${lineY}" font-size="10" fill="#74827f">部門長</text><text x="${cardX + 62}" y="${lineY}" font-size="11" font-weight="600" fill="#344442">${escapeXml(department.manager.name)}</text>`,
      );
      lineY += 21;
    }
    department.members.slice(0, 4).forEach((member) => {
      const position = member.position
        ? ` · ${escapeXml(member.position)}`
        : "";
      output.push(
        `<text x="${cardX + 14}" y="${lineY}" font-size="10" fill="#52605d">${escapeXml(member.name)}${position}</text>`,
      );
      lineY += 19;
    });
    if (department.members.length > 4) {
      output.push(
        `<text x="${cardX + 14}" y="${lineY}" font-size="9" fill="#74827f">ほか ${department.members.length - 4}名</text>`,
      );
    } else if (!department.members.length && !department.manager) {
      output.push(
        `<text x="${cardX + 14}" y="${lineY}" font-size="10" fill="#9aa5a3">所属メンバーなし</text>`,
      );
    }
    output.push("</g>");
  }

  async function exportPng() {
    try {
      const data = await getChartData();
      if (!data.roots.length) throw new Error("出力できる部署がありません。");
      data.roots.forEach(measureDepartment);
      const padding = 32;
      const rootGap = 36;
      const contentWidth =
        data.roots.reduce((sum, root) => sum + root.treeWidth, 0) +
        Math.max(0, data.roots.length - 1) * rootGap;
      const contentHeight = Math.max(
        ...data.roots.map((root) => root.treeHeight),
      );
      const width = contentWidth + padding * 2;
      const height = contentHeight + padding * 2 + 28;
      const output = [
        `<rect width="100%" height="100%" fill="#fff"/><text x="${padding}" y="${padding + 8}" font-family="Arial,sans-serif" font-size="16" font-weight="700" fill="#173b39">組織図</text>`,
      ];
      let rootX = padding;
      data.roots.forEach((root) => {
        drawDepartment(root, rootX, padding + 28, output);
        rootX += root.treeWidth + rootGap;
      });
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Arial,sans-serif">${output.join("")}</svg>`;
      const image = new Image();
      const objectUrl = URL.createObjectURL(
        new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
      );
      image.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = width * 2;
        canvas.height = height * 2;
        const context = canvas.getContext("2d");
        if (!context) {
          URL.revokeObjectURL(objectUrl);
          return alert("PNGを作成できませんでした。");
        }
        context.scale(2, 2);
        context.drawImage(image, 0, 0);
        URL.revokeObjectURL(objectUrl);
        canvas.toBlob((blob) => {
          if (!blob) return alert("PNGを作成できませんでした。");
          const link = document.createElement("a");
          link.href = URL.createObjectURL(blob);
          link.download = "organization-chart.png";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        }, "image/png");
      };
      image.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        alert("PNGを作成できませんでした。");
      };
      image.src = objectUrl;
    } catch (error) {
      console.error(error);
      alert(error.message);
    }
  }

  document.addEventListener("click", (event) => {
    const departmentButton = event.target.closest(".org-dept-open");
    if (departmentButton) showDepartment(departmentButton.dataset.deptId);
  });
  document
    .getElementById("org-detail-close")
    .addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  document
    .getElementById("org-export-png")
    .addEventListener("click", exportPng);
  document
    .getElementById("org-export-pdf")
    .addEventListener("click", () => window.print());
  getChartData().catch((error) => console.error(error));
})();
