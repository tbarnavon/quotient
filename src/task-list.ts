import { z } from 'zod';

/** `waiting` needs the user; `dropped` will not be done. Both must say why. */
export const taskStatuses = ['pending', 'in_progress', 'completed', 'waiting', 'dropped'] as const;
export const taskListSchema = z.object({
  tasks: z.array(z.object({
    text: z.string().trim().min(1).max(300),
    status: z.enum(taskStatuses),
    note: z.string().trim().min(1).max(300).optional(),
  }).strict().refine(task => task.note || !['waiting', 'dropped'].includes(task.status), 'Say why in note when a task is waiting or dropped')).min(1).max(50),
}).strict();
export type Task = z.infer<typeof taskListSchema>['tasks'][number];
export const maxTaskReminders = 5;
/** Commands, workers and file changes allowed before the list must be sent again. */
export const maxWorkBetweenLists = 10;

export const openTasks = (tasks: Task[]): Task[] => tasks.filter(task => task.status === 'pending' || task.status === 'in_progress');

/** ACP plans have three statuses, so the others stay visibly undone and carry their reason. */
export function planEntries(tasks: Task[]): { content: string; priority: 'medium'; status: 'pending' | 'in_progress' | 'completed' }[] {
  return tasks.map(({ text, status, note }) => ({
    content: status === 'waiting' ? `${text} (waiting for you: ${note})` : status === 'dropped' ? `${text} (not done: ${note})` : text,
    priority: 'medium',
    status: status === 'waiting' || status === 'dropped' ? 'pending' : status,
  }));
}

/** What the last list left unfinished, for the request that follows it. */
export function carriedTasks(tasks: Task[]): string {
  const left = tasks.filter(task => task.status !== 'completed' && task.status !== 'dropped');
  return left.length ? `\n\n[Quotient: these tasks of your last task list are unfinished. Put those that still apply in the list you write now: ${JSON.stringify(left)}]` : '';
}

export function taskReminder(open: Task[]): string {
  return `[Quotient: automatic check, not a message from the user. You ended your turn while these tasks are open: ${JSON.stringify(open)}. Do what is left and update the list. If a task is in fact done, mark it completed; if it needs the user, mark it waiting; if it will not be done, mark it dropped, with the reason in note. Then tell the user only what is new since your last message.]`;
}
