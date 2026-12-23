const CODE_KEYWORD_PATTERN =
  /^\s*(?:import|export|const|let|var|function|class|interface|type|return|if|for|while|async|await|def|print)\b/;
const CODE_PUNCTUATION_PATTERN = /(?:=>|[()[\]{};=<>])/;

export const isCodeLikeText = (content: string): boolean => {
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length < 2) {
    return false;
  }

  const syntaxLines = lines.filter(
    (line) =>
      CODE_KEYWORD_PATTERN.test(line) || CODE_PUNCTUATION_PATTERN.test(line),
  ).length;
  const indentedLines = lines.filter((line) => /^\s{2,}\S/.test(line)).length;

  return syntaxLines >= 2 || (syntaxLines > 0 && indentedLines > 0);
};
