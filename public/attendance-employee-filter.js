(function (root, createApi) {
  const api = createApi();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.attendanceEmployeeFilter = api;
  }
})(typeof globalThis === "undefined" ? this : globalThis, function () {
  function filterEmployeeOptions(options, department, selectedEmployeeId) {
    const filteredOptions = options.filter(
      (option) => !department || option.department === department,
    );
    const selectedValue = filteredOptions.some(
      (option) => option.value === selectedEmployeeId,
    )
      ? selectedEmployeeId
      : "";

    return { options: filteredOptions, selectedValue };
  }

  return { filterEmployeeOptions };
});
