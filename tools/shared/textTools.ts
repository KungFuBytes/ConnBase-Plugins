const MAX_INPUT = 1_048_576;
export const MAX_OUTPUT = 4 * MAX_INPUT;

export function createTextTool(transform: (text: string, forward: boolean) => string, action: string, reverse: string) {
  return ({ text }: { text: string }) => {
    const backward = text.startsWith('!' + reverse + '\n');
    if (backward || text.startsWith('!' + action + '\n')) text = text.slice(text.indexOf('\n') + 1);
    try {
      if (text.length > MAX_INPUT) throw new Error('输入过长，请分段处理。单次上限为 1,048,576 个 UTF-16 码元。');
      return { type: 'text', text: transform(text, !backward) } as const;
    } catch (error) {
      return { type: 'json', value: { error: error instanceof Error ? error.message : String(error) } } as const;
    }
  };
}
