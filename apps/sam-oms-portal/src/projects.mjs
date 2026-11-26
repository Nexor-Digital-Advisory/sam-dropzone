// Pure project filtering for the pinned portal.v1 fixture.
// Kept out of app.mjs so the filter behaviour can be tested without a DOM.

function normalize(value) {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("en-GB").trim();
}

export function filterProjects(projects, { query = "", status = "all", priority = "all" } = {}) {
  const terms = normalize(query).split(" ").filter(Boolean);
  return projects.filter((project) => {
    const text = normalize([project.id, project.code, project.name, project.summary, project.owner].join(" "));
    return (status === "all" || project.status === status)
      && (priority === "all" || project.priority === priority)
      && terms.every((term) => text.includes(term));
  });
}
