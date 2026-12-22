/** A GitHub-PR-shaped page: a long nav, a long footer, content links with long hrefs and empty inputs. */
export function prPageHtml(): string {
  const link = (i: number, where: string) =>
    `<a href="https://github.example.test/org/repo/${where}/${i}?tab=files&diff=split&w=1&utm_source=nav-${i}">${where} link ${i}</a>`;
  const many = (n: number, where: string) => Array.from({ length: n }, (_, i) => `<li>${link(i, where)}</li>`).join("");
  const inputs = Array.from({ length: 5 }, (_, i) => `<input aria-label="Field ${i}">`).join("");
  return `<nav aria-label="Global"><ul>${many(40, "nav")}</ul></nav>
    <main><h1>Fix the thing</h1><ul>${many(30, "pull")}</ul><form>${inputs}</form></main>
    <footer><ul>${many(20, "footer")}</ul></footer>`;
}
