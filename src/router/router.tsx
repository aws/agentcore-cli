import type { Argument, Flag, GlobalFlag, Handler } from "./handler";
import { type Middleware, type MiddlewareProvider, isMiddlewareProvider } from "./middleware";
import { type Context, type ContextKey, ValueContext, contextKey } from "./context";
import {
  applyGlobalFlags,
  attributeName,
  formatParameterDetails,
  parseFlags,
  toOption,
} from "./flags";
import { parseArguments, toCommanderArgument } from "./args";
import { Command, CommanderError, Option } from "commander";
import { InputValidationError } from "../errors";
import type { Logger } from "../logging";
import type { GlobalConfigAccessor } from "../globalConfig";
import type { Project } from "../handlers/project/types";
import { type MetricEvent } from "../telemetry";

// CommandKey exposes the Commander Command for the executing leaf via context.
export const CommandKey: ContextKey<Command> = contextKey<Command>("commander.command");
// PathKey exposes the path to the executing leaf via context.
export const PathKey: ContextKey<string> = contextKey<string>("path");

export const LoggerKey = contextKey<Logger>("logger");
export const PlatformKey = contextKey<NodeJS.Platform>("platform");

export const CommandRunMetricEventKey =
  contextKey<MetricEvent<"cli.command_run">>("commandRunMetricEvent");

export const GlobalConfigAccessorKey: ContextKey<GlobalConfigAccessor> =
  contextKey<GlobalConfigAccessor>("globalConfigAccessor");
export const ProjectKey = contextKey<Project>("project");

// RoutedCommand keeps the compiled handler and Commander command tree together.
// TUI consumers can therefore read handler metadata without module-level state.
class RoutedCommand extends Command {
  // menuSectionStart is the title of the divider the parent router's menu
  // draws above this command, if the router declared one before it.
  menuSectionStart?: string;
  // listedInMenu keeps a command without a screen in place in the parent's
  // menu instead of moving it below the command-line-only divider.
  listedInMenu = false;
  compatibilityParent?: Command;

  constructor(readonly handler: Handler) {
    super(handler.name());
  }
}

export function isTuiCommandSupported(command: Command): boolean {
  return command instanceof RoutedCommand ? command.handler.doesSupportTui() : true;
}

export function commandMenuSectionStart(command: Command): string | undefined {
  return command instanceof RoutedCommand ? command.menuSectionStart : undefined;
}

export function isListedInMenu(command: Command): boolean {
  return command instanceof RoutedCommand && command.listedInMenu;
}

// commandParameterDetails is the "Parameter details" section `--help` appends
// for flags with long-form documentation; undefined when the command has none.
// Commander emits added help text only on outputHelp, so helpInformation()
// does not include it and a TUI rendering of the help must ask for it.
export function commandParameterDetails(command: Command): string | undefined {
  return command instanceof RoutedCommand
    ? formatParameterDetails(command.handler.flags())
    : undefined;
}

interface TuiChildSupportProvider {
  supportsTuiCommand(commandName: string): boolean;
}

function isTuiChildSupportProvider(h: Handler): h is Handler & TuiChildSupportProvider {
  return typeof (h as Partial<TuiChildSupportProvider>).supportsTuiCommand === "function";
}

interface MenuLayoutProvider {
  menuSectionStartOf(commandName: string): string | undefined;
  helpGroupOf(commandName: string): string | undefined;
  isListedInMenu(commandName: string): boolean;
}

function isMenuLayoutProvider(h: Handler): h is Handler & MenuLayoutProvider {
  return typeof (h as Partial<MenuLayoutProvider>).menuSectionStartOf === "function";
}

function withEffectiveTuiSupport(handler: Handler, supported: boolean): Handler {
  return {
    name: () => handler.name(),
    description: () => handler.description(),
    flags: () => handler.flags(),
    arguments: () => handler.arguments(),
    doesSupportTui: () => supported,
    handle: (ctx, flags, args) => handler.handle(ctx, flags, args),
    children: () => handler.children(),
  };
}

// DefaultHandle runs when a group is selected without a subcommand (e.g.
// `agentcore` or `agentcore harness`). It reads group-level/global flags from the
// context; own flags/arguments are not supported, so it receives empty objects.
export type DefaultHandle = (ctx: Context, flags: {}, args: {}) => Promise<void>;

// DefaultHandlerProvider is a branch node that also carries a leaf-like handler to
// execute when the branch is invoked without a subcommand. The returned Handler is
// adapted from the group's DefaultHandle (see Router.default).
export interface DefaultHandlerProvider {
  defaultHandler(): Handler | undefined;
}

export function isDefaultHandlerProvider(h: Handler): h is Handler & DefaultHandlerProvider {
  return typeof (h as Partial<DefaultHandlerProvider>).defaultHandler === "function";
}

// declareFlags wires a node's zod-typed flags onto a Commander command. Each
// flag's option shape (value/toggle, variadic, required, default) is derived
// from its schema; see flags.ts/toOption.
function declareFlags(c: Command, flags: Flag[]): void {
  for (const flag of flags) {
    c.addOption(toOption(flag));
  }
}

// Commander diagnostics can echo unknown option values or excess arguments.
// A compatibility family may accept secret sources, so reject parser errors
// without retaining raw argv in the error or writing it to stderr.
function protectCompatibilityParseErrors(command: Command): void {
  command.configureOutput({
    outputError: () => {
      throw new InputValidationError(
        "Invalid command options or arguments; run --help for supported flags",
      );
    },
  });
}

function declareArguments(c: Command, args: Argument[]): void {
  for (const arg of args) {
    c.addArgument(toCommanderArgument(arg));
  }
}

function withValidation(ownFlags: Flag[]): Middleware {
  return (node: Handler) => ({
    name: () => node.name(),
    description: () => node.description(),
    flags: () => node.flags(),
    arguments: () => node.arguments(),
    doesSupportTui: () => node.doesSupportTui(),
    children: () => node.children(),
    handle: async (ctx) => {
      const command = ctx.require(CommandKey);
      const flags = parseFlags(ownFlags, command.optsWithGlobals());
      const args = parseArguments(node.arguments(), command);
      await node.handle(ctx, flags, args);
    },
  });
}

// attachAction wires `node` as the executing handler for command `c`. The
// accumulated middleware `stack` wraps the node (ancestor-first, via reduceRight),
// `globals` are validated and injected into the context under their keys, and the
// node's own `ownFlags` are parsed into the typed object handed to `handle`. This
// is shared by leaves and by a group's default handler so both execute uniformly.
function attachAction(
  c: Command,
  node: Handler,
  ctx: Context,
  stack: Middleware[],
  globals: GlobalFlag[],
  ownFlags: Flag[],
): void {
  const wrapped = stack.reduceRight((h, mw) => mw(h), withValidation(ownFlags)(node));
  // `optsWithGlobals()` merges this command's options with all ancestors', so
  // group-level flags declared higher in the tree are visible here regardless
  // of where they appear on the command line.
  c.action(async (...actionArgs: unknown[]) => {
    const command = actionArgs[actionArgs.length - 1] as Command;
    const allOptions = command.optsWithGlobals();

    recordCommandPath(ctx);

    if (command instanceof RoutedCommand && command.compatibilityParent && command.args.length) {
      throw new InputValidationError(
        `Compatibility options cannot be combined with a provider subcommand or positional arguments`,
      );
    }

    // A group's default action also receives positionals that matched no child.
    // Those are typos, not arguments, so they are named before the default runs.
    if (command.commands.length > 0 && command.args.length > 0) {
      const names = command.commands.map((child) => child.name()).join(", ");
      throw new InputValidationError(
        `unknown command '${command.args[0]}' for '${command.name()}'. Available commands: ${names}`,
      );
    }

    // Inherited group/global flags -> context (typed, read via ctx.value(key)).
    let leafCtx = ctx.withValue(CommandKey, command);
    leafCtx = applyGlobalFlags(globals, allOptions, leafCtx);

    const namedFlags = Object.fromEntries(
      ownFlags.map((f) => [f.name, allOptions[attributeName(f.name)]]),
    );
    const namedArgs = Object.fromEntries(
      node.arguments().map((a, i) => [a.name, command.processedArgs[i]]),
    );

    await wrapped.handle(leafCtx, namedFlags, namedArgs);
  });
}

// globalFlagsOf recovers the GlobalFlags (which double as context keys) from a
// node's declared flags. Only group flags created via globalFlag() carry a key.
function globalFlagsOf(node: Handler): GlobalFlag[] {
  return node.flags().filter((f): f is GlobalFlag => "id" in f);
}

/** Add the command path to active command run metric **/
function recordCommandPath(ctx: Context): void {
  ctx.value(CommandRunMetricEventKey)?.setAttributes({ command_path: ctx.value(PathKey) });
}

// compile walks the Handler tree into a Commander Command tree.
//
// `stack` is the accumulated middleware declared by ancestors. A node's own
// middleware is appended before descending, so middleware applies *down* the
// tree. The stack is materialized only at leaves (branches never execute), and
// `reduceRight` makes ancestor middleware the outermost wrapper so it runs first.
//
// `inheritedGlobals` are the group-level flags declared by ancestor groups. They
// accumulate down the tree the same way; at a leaf each is validated and injected
// into the context under its own key, so any descendant can read a group-level /
// global flag via `ctx.value(theGlobalFlag)`. A leaf's *own* flags remain the
// statically-typed object handed to `handle`.
export function compile(
  node: Handler,
  ctx: Context,
  stack: Middleware[] = [],
  inheritedGlobals: GlobalFlag[] = [],
  tuiSupported = true,
): Command {
  const effectiveTuiSupport = tuiSupported && node.doesSupportTui();
  const compiledNode = withEffectiveTuiSupport(node, effectiveTuiSupport);
  const c = new RoutedCommand(compiledNode);
  c.addHelpCommand(false);
  const defaultHelp = c.createHelp();
  c.configureHelp({
    showGlobalOptions: true,
    subcommandTerm: (command) => command.name(),
    ...(node instanceof Router && node.configuredVersion()
      ? {
          visibleOptions: (command: Command) => [
            ...defaultHelp.visibleOptions(command),
            new Option("-V, --version", "display the CLI version"),
          ],
        }
      : {}),
  });
  c.description(node.description());

  const fallback = isDefaultHandlerProvider(node) ? node.defaultHandler() : undefined;
  const ownFlags = node.flags();
  declareFlags(c, [...ownFlags, ...(node.children().length ? [] : (fallback?.flags() ?? []))]);
  declareArguments(c, node.arguments());

  if (ownFlags.some((f) => f.group)) {
    c.addHelpOption(
      new Option("-h, --help", "display help for command").helpGroup("Other options:"),
    );
  }

  // Flags with long-form documentation get a "Parameter details" section after
  // the option list in `--help` output.
  const parameterDetails = formatParameterDetails(ownFlags);
  if (parameterDetails) {
    c.addHelpText("after", parameterDetails);
  }

  const own = isMiddlewareProvider(node) ? node.middlewares() : [];
  const nextStack = [...stack, ...own];

  const path = ctx.value(PathKey) || "";
  const newPath = `${path}/${node.name()}`;
  ctx = ctx.withValue(PathKey, newPath);

  // commander may fail on invalid flags before we are able to record on the happy path, so we must record here as well
  c.exitOverride((e) => {
    recordCommandPath(ctx);
    throw e;
  });

  const children = node.children();
  if (children.length > 0) {
    // attaching both children and subcommands leads to ambiguity.
    if (node.arguments().length > 0) {
      throw new Error(
        `Invalid command '${node.name()}' contains both subcommands and positional arguments.`,
      );
    }
    // A group's own global flags become inherited flags for everything beneath it.
    const childGlobals = [...inheritedGlobals, ...globalFlagsOf(node)];
    for (const child of children) {
      const childTuiSupported =
        effectiveTuiSupport &&
        (!isTuiChildSupportProvider(node) || node.supportsTuiCommand(child.name()));
      const childCommand = compile(child, ctx, nextStack, childGlobals, childTuiSupported);
      if (isMenuLayoutProvider(node) && childCommand instanceof RoutedCommand) {
        childCommand.menuSectionStart = node.menuSectionStartOf(child.name());
        childCommand.listedInMenu = node.isListedInMenu(child.name());
        const helpGroup = node.helpGroupOf(child.name());
        if (helpGroup) childCommand.helpGroup(helpGroup);
      }
      if (fallback?.flags().length) protectCompatibilityParseErrors(childCommand);
      c.addCommand(childCommand);
    }
    // A group may also carry a default handler that runs when it is invoked
    // without a subcommand. It executes with this group's own middleware and can
    // read this group's own globals (plus inherited ones) from the context; it
    // parses its local flags only on this no-subcommand path.
    if (fallback?.flags().length) {
      // Commander routes unmatched options to this hidden default command. Its
      // flags therefore never become parent/global options of the typed leaves.
      // Keep the public group's path and metadata for middleware and the wizard.
      const compatibility = new RoutedCommand(withEffectiveTuiSupport(fallback, false));
      protectCompatibilityParseErrors(c);
      protectCompatibilityParseErrors(compatibility);
      compatibility.name("__compatibility");
      compatibility.compatibilityParent = c;
      compatibility.allowExcessArguments();
      declareFlags(compatibility, fallback.flags());
      compatibility.exitOverride((error) => {
        recordCommandPath(ctx);
        throw error;
      });
      compatibility.helpInformation = () => c.helpInformation();
      c.addCommand(compatibility, { isDefault: true, hidden: true });
      c.hook("preSubcommand", (_parent, child) => {
        if (child === compatibility && c.args[0] === compatibility.name()) {
          throw new InputValidationError("Choose a documented provider subcommand");
        }
      });
      attachAction(
        compatibility,
        withEffectiveTuiSupport(fallback, effectiveTuiSupport && fallback.doesSupportTui()),
        ctx,
        [...nextStack, ...(isMiddlewareProvider(fallback) ? fallback.middlewares() : [])],
        childGlobals,
        fallback.flags(),
      );
    } else if (fallback) {
      c.allowExcessArguments();
      attachAction(
        c,
        withEffectiveTuiSupport(fallback, effectiveTuiSupport && fallback.doesSupportTui()),
        ctx,
        nextStack,
        childGlobals,
        [],
      );
    }
  } else if (fallback) {
    attachAction(
      c,
      withEffectiveTuiSupport(fallback, effectiveTuiSupport && fallback.doesSupportTui()),
      ctx,
      [...nextStack, ...(isMiddlewareProvider(fallback) ? fallback.middlewares() : [])],
      inheritedGlobals,
      fallback.flags(),
    );
  } else {
    // Middleware wraps the node here; the wrapper's logic runs at leaf execution.
    attachAction(c, compiledNode, ctx, nextStack, inheritedGlobals, ownFlags);
  }

  return c;
}

export class Router implements Handler, MiddlewareProvider, DefaultHandlerProvider {
  private mws: Middleware[] = [];
  private handlers: Handler[] = [];
  private globalFlags: GlobalFlag[] = [];
  private defaultHandle?: DefaultHandle;
  private defaultLeafHandler?: Handler;
  private tuiCommandNames?: ReadonlySet<string>;
  private sectionStarts = new Map<string, string>();
  private pendingSection?: string;
  private helpGroups = new Map<string, string>();
  private activeHelpGroup?: string;
  private menuListed = new Set<string>();
  private cliVersion?: string;

  constructor(
    private readonly cmdName: string,
    private readonly cmdDescription: string = "",
  ) {}

  // --- Router authoring API ---

  use(...middlewares: Middleware[]): this {
    this.mws.push(...middlewares);
    return this;
  }

  handler(handler: Handler): this {
    this.handlers.push(handler);
    if (this.pendingSection !== undefined) {
      this.sectionStarts.set(handler.name(), this.pendingSection);
      this.pendingSection = undefined;
    }
    if (this.activeHelpGroup) this.helpGroups.set(handler.name(), this.activeHelpGroup);
    return this;
  }

  groupFlags(...flags: GlobalFlag[]): this {
    this.globalFlags.push(...flags);
    return this;
  }

  // supportedTuiCommands limits this router's interactive menu and bare-command
  // TUI dispatch to the named children. Without this call, every child keeps the
  // existing TUI behavior.
  supportedTuiCommands(...commands: string[]): this {
    this.tuiCommandNames = new Set(commands);
    return this;
  }

  supportsTuiCommand(commandName: string): boolean {
    return this.tuiCommandNames?.has(commandName) ?? true;
  }

  // menuSection draws a titled divider in this router's interactive menu above
  // the next registered handler; the commands after it belong to that section
  // until the next divider. `--help` is unaffected: it lists commands in
  // registration order.
  menuSection(title: string): this {
    this.pendingSection = title;
    return this;
  }

  // helpSection starts a command group in --help without changing the TUI menu.
  // Children stay in this help group until another helpSection is declared.
  helpSection(title: string): this {
    this.activeHelpGroup = `${title.charAt(0).toUpperCase()}${title.slice(1)}:`;
    return this;
  }

  // commandSection starts a section in both the TUI menu and --help.
  // Children stay in this help group until another commandSection is declared.
  commandSection(title: string): this {
    this.menuSection(title);
    return this.helpSection(title);
  }

  menuSectionStartOf(commandName: string): string | undefined {
    return this.sectionStarts.get(commandName);
  }

  helpGroupOf(commandName: string): string | undefined {
    return this.helpGroups.get(commandName);
  }

  // listInMenu keeps a child with a TUI handoff in its registered place in the
  // interactive menu. Names that are not registered children are ignored.
  listInMenu(...commands: string[]): this {
    for (const command of commands) this.menuListed.add(command);
    return this;
  }

  isListedInMenu(commandName: string): boolean {
    return this.menuListed.has(commandName);
  }

  // default registers a handler that runs when this group is selected without a
  // subcommand (e.g. `agentcore` or `agentcore harness`). It reads group-level
  // flags from the context and has no own flags/arguments.
  default(fn: DefaultHandle): this {
    this.defaultLeafHandler = undefined;
    this.defaultHandle = fn;
    return this;
  }

  /** Preserve a flat command when adding subcommands, without inheriting its local flags. */
  defaultLeaf(handler: Handler): this {
    if (handler.arguments().length || handler.children().length) {
      throw new Error("A default leaf cannot declare arguments or children");
    }
    this.defaultHandle = undefined;
    this.defaultLeafHandler = handler;
    return this;
  }

  // version makes a bare `--version`/`-V` on this router print the given
  // string and exit 0. It is handled before Commander parses (root command
  // only, like the original CLI) rather than registered as a Commander
  // option: a root-level --version option would shadow subcommands that
  // declare their own `--version <value>` flag (e.g. `harness version get`).
  version(version: string): this {
    this.cliVersion = version;
    return this;
  }

  configuredVersion(): string | undefined {
    return this.cliVersion;
  }

  // --- Handler API: a router is itself a mountable branch node ---

  name(): string {
    return this.cmdName;
  }

  description(): string {
    return this.cmdDescription;
  }

  // A router's flags are group-level (global): declared here, inherited by every
  // descendant and exposed through the context.
  flags(): Flag[] {
    return this.globalFlags;
  }

  // global arguments are not supported.
  arguments(): Argument[] {
    return [];
  }

  doesSupportTui(): boolean {
    return true;
  }

  // A group/branch never executes directly; it just hosts subcommands.
  async handle(_ctx: Context, _flags: any, _args: any): Promise<void> {}

  children(): Handler[] {
    return this.handlers;
  }

  // --- MiddlewareProvider: exposes this level's middleware to the walk ---

  middlewares(): Middleware[] {
    return this.mws;
  }

  // --- DefaultHandlerProvider: adapts the registered DefaultHandle into a leaf-
  // like Handler so compile() can wrap it in middleware and execute it uniformly.

  defaultHandler(): Handler | undefined {
    if (this.defaultLeafHandler) return this.defaultLeafHandler;
    const fn = this.defaultHandle;
    if (!fn) return undefined;
    return {
      name: () => this.cmdName,
      description: () => this.cmdDescription,
      flags: () => [],
      arguments: () => [],
      doesSupportTui: () => true,
      handle: fn,
      children: () => [],
    };
  }

  // --- Router execution ---

  async route(argv: string[], ctx: Context = ValueContext.EmptyContext()): Promise<void> {
    const commandArgs = argv.slice(2);
    if (
      this.cliVersion &&
      commandArgs.length === 1 &&
      (commandArgs[0] === "--version" || commandArgs[0] === "-V")
    ) {
      recordCommandPath(ctx.withValue(PathKey, `/${this.cmdName}/version`));
      process.stdout.write(`${this.cliVersion}\n`);
      // The same exit shape Commander's own version option produces, so the
      // error layer maps it to a silent exit 0.
      throw new CommanderError(0, "commander.version", this.cliVersion);
    }

    const command = compile(this, ctx);
    await command.parseAsync(argv);
  }
}
