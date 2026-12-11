// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
/** @module pluginAPI */
'use strict'
/* !
    region header
    Copyright Torben Sickert (info["~at~"]tsickert.com) 16.12.2012

    License
    -------

    This library written by Torben Sickert stands under a creative commons
    naming 4.0 international license.
    See https://creativecommons.org/licenses/by/4.0/deed.de
    endregion
*/
// region imports
import type {
    Encoding,
    FirstParameter,
    Mapping,
    RecursiveAsyncEvaluateable,
    RecursiveEvaluateable
} from 'clientnode'
import type {SpawnSyncReturns} from 'child_process'
import type {
    APIFunction,
    BaseState,
    ChangedAPIFileState,
    ChangedConfigurationState,
    Configuration,
    EvaluateablePartialConfiguration,
    HookPromiseResult,
    MetaPluginConfiguration,
    PackageConfiguration,
    Plugin,
    PluginChange,
    PluginConfiguration,
    PluginPreloader,
    ServicePromisesState
} from './type'

import {spawnSync as spawnChildProcessSync} from 'child_process'
import {
    copy,
    delimitedToCamelCase,
    evaluateAsyncDynamicData,
    evaluateDynamicData,
    extend,
    getUTCTimestamp,
    importFilesystemAPI,
    isDirectory,
    isFile,
    isFunction,
    isPlainObject,
    Logger,
    modifyObject,
    removeKeyPrefixes,
    removeKeysInEvaluation,
    represent,
    sortTopological,
    UTILITY_SCOPE
} from 'clientnode'
import fileSystemSynchronous from 'fs'
import fileSystem, {access, constants, readdir, stat} from 'fs/promises'
import path, {basename, extname, join, resolve} from 'path'

import baseConfiguration from './configurator'
// endregion
export const log = new Logger({name: 'web-node.plugin-api'})

export const PLUGIN_PRELOADER: PluginPreloader = {}

await importFilesystemAPI()

/**
 * Calls all plugin methods for given trigger description asynchronous and
 * waits for their resolved promises.
 * @param givenState - Contains runtime information about current hook.
 * @param parameters - Additional parameters to forward into plugin api.
 * @returns A promise which resolves when all callbacks have resolved their
 * promise holding given potentially modified data.
 */
export const callStack = async <
    State extends BaseState<unknown> = ServicePromisesState, Output = undefined
>(
    givenState: Omit<State, 'pluginAPI'>, ...parameters: Array<unknown>
): HookPromiseResult<Output> => {
    const state = {...givenState, pluginAPI} as State
    const {configuration, hook, plugins} = state

    const isConfigurationHook: boolean =
        hook.endsWith('ConfigurationLoaded') ||
        hook.endsWith('ConfigurationHotLoaded')

    if (configuration.core.plugin.hotReloading) {
        if (!isConfigurationHook) {
            const pluginsWithChangedConfiguration: Array<Plugin> =
                await hotReloadConfigurationFile(
                    plugins,
                    configuration.core.plugin.configuration.propertyNames
                )

            if (pluginsWithChangedConfiguration.length) {
                void log.info(
                    'Configuration for "' +
                    pluginsWithChangedConfiguration
                        .map((plugin: Plugin): string => plugin.name)
                        .join('", "') +
                    '" has been changed: reloading initialized.'
                )

                const localState: State & ChangedConfigurationState = {
                    ...state,
                    triggerHook: state.hook,
                    pluginsWithChangedConfiguration
                }

                await callStack<State & ChangedConfigurationState>(
                    {...localState, hook: 'preConfigurationHotLoaded'}
                )

                await loadConfigurations(plugins, configuration)

                await callStack<State & ChangedConfigurationState>(
                    {...localState, hook: 'postConfigurationHotLoaded'}
                )
            }
        }

        if (hook !== 'apiFileReloaded') {
            const pluginsWithChangedAPIFiles: Array<Plugin> =
                await hotReloadAPIFile(plugins)

            if (pluginsWithChangedAPIFiles.length) {
                void log.info(
                    'API-file for "' +
                    `${pluginsWithChangedAPIFiles.map((
                        plugin: Plugin
                    ): string => plugin.name).join('", "')}"`,
                    'has been changed: reloading initialized.'
                )

                await callStack<State & ChangedAPIFileState>({
                    ...state,
                    hook: 'apiFileReloaded',
                    pluginsWithChangedAPIFiles,
                    triggerHook: state.hook
                })
            }
        }
    }

    let data = givenState.data as Output
    for (const plugin of plugins)
        if (plugin.api) {
            let result: Output
            try {
                result = await (
                    plugin.api as
                        unknown as
                        APIFunction<Promise<Output>, State>
                )(state, ...parameters)
            } catch (error) {
                if ((error as {message?: string}).message?.startsWith(
                    'NotImplemented:'
                ))
                    continue

                throw new Error(
                    `Plugin "${plugin.internalName}" ` +
                    (
                        (plugin.internalName === plugin.name) ?
                            '' :
                            `(${plugin.name}) `
                    ) +
                    `throws: ${represent(error)} during asynchronous ` +
                    `hook "${hook}".`,
                    {cause: error}
                )
            }

            data = result
            // NOTE: The next plugin gets the (maybe) modified data.
            ;(state as {data: unknown}).data = result

            void log.info(
                `Ran asynchronous hook "${hook}" for plugin "${plugin.name}".`
            )
        }

    // NOTE: If payload is a promise, we need to wrap to avoid waiting for that
    // as well when calling a call stack with the "await" syntax.
    if (data !== null && typeof data === 'object' && 'then' in data)
        return {promise: data}

    return data
}
/**
 * Calls all plugin methods for given trigger description synchronous.
 * @param givenState - Contains runtime information about current hook.
 * @param parameters - Additional parameters to forward into plugin api.
 * @returns Given potentially modified data.
 */
export const callStackSynchronous = <
    State extends BaseState<unknown> = ServicePromisesState, Output = void
>(
        givenState: Omit<State, 'pluginAPI'>, ...parameters: Array<unknown>
    ): Output => {
    const state = {...givenState, pluginAPI} as State
    const {configuration, hook, plugins} = state

    let data = givenState.data as Output
    for (const plugin of plugins)
        if (plugin.api) {
            let result: Output
            try {
                result = (plugin.api as unknown as APIFunction<Output, State>)(
                    state, ...parameters
                )
            } catch (error) {
                if ((error as {message?: string}).message?.startsWith(
                    'NotImplemented:'
                ))
                    continue

                throw new Error(
                    `Plugin "${plugin.internalName}" ` +
                    (
                        (plugin.internalName === plugin.name) ?
                            '' :
                            `(${plugin.name}) `
                    ) +
                    `throws: ${represent(error)} during synchronous hook` +
                    `"${hook}".`,
                    {cause: error}
                )
            }

            data = result
            // NOTE: The next plugin gets the (maybe) modified data.
            ;(state as {data: unknown}).data = result

            if (configuration.core.debug)
                void log.info(
                    `Ran synchronous hook "${hook}" for plugin`,
                    `"${plugin.name}".`
                )
        }

    return data
}
/**
 * Converts given plugin name into the corresponding internal representation.
 * @param name - Name to convert.
 * @param regularExpression - Regular expression pattern which extracts
 * relevant name path as first match group.
 * @returns Transformed name.
 */
export const determineInternalName = (
    name: string, regularExpression: RegExp
): string => {
    return delimitedToCamelCase(name.replace(
        regularExpression,
        (fullMatch: string, firstMatch: string | number): string =>
            typeof firstMatch === 'string' ? firstMatch : fullMatch
    ))
}
/**
 * Evaluates given configuration object by letting plugins package sub
 * structure untouched.
 * @param configuration - Evaluable configuration structure.
 * @returns Resolved configuration.
 */
export const evaluateConfiguration = async <
    Type extends Mapping<unknown> = Configuration
>(configuration: RecursiveEvaluateable<Type> | Type): Promise<Type> => {
    /*
        NOTE: We have to back up, remove and restore all plugin specific
        package configuration to avoid evaluation non web node#
        configuration structures.
    */
    const pluginPackageConfigurationBackup: Mapping<PackageConfiguration> = {}
    for (const [name, subConfiguration] of Object.entries(configuration))
        if ((subConfiguration as Partial<PluginConfiguration>).package) {
            pluginPackageConfigurationBackup[name] =
                (subConfiguration as PluginConfiguration).package
            delete (subConfiguration as Partial<PluginConfiguration>).package
        }

    const now = new Date()

    const evaluationOptions = {
        scope: {
            ...UTILITY_SCOPE,
            currentPath: process.cwd(),
            fs: fileSystem,
            path,
            module,
            // NOTE: This module is bundled into the "dist/" folder.
            webNodePath: resolve(__dirname, '..'),
            now,
            nowUTCTimestamp: getUTCTimestamp(now)
        }
    }
    configuration = await evaluateAsyncDynamicData<Type>(
        evaluateDynamicData<RecursiveAsyncEvaluateable<Type>>(
            removeKeysInEvaluation(configuration as Mapping<unknown>) as
                RecursiveEvaluateable<RecursiveAsyncEvaluateable<Type>>,
            {
                ...evaluationOptions,
                scope: {
                    ...evaluationOptions.scope,
                    fs: fileSystemSynchronous
                }
            }
        ),
        evaluationOptions
    )

    for (const [name, pluginPackageConfiguration] of Object.entries(
        pluginPackageConfigurationBackup
    ))
        (configuration as unknown as Configuration)[name].package =
            pluginPackageConfiguration

    return configuration
}
/**
 * Checks for changed plugin api file in given plugins and reloads them if
 * necessary (new timestamp).
 * @param plugins - List of plugins to search for updates in.
 * @returns A list with plugins which have a changed api scope.
 */
export const hotReloadAPIFile = async (
    plugins: Array<Plugin>
): Promise<Array<Plugin>> => {
    const pluginsWithChangedFiles: Array<Plugin> = []
    const pluginChanges: Array<PluginChange> =
        await hotReloadFiles('api', 'scope', plugins)

    for (const pluginChange of pluginChanges)
        if (pluginChange.oldScope) {
            // NOTE: We have to migrate old plugin api's scope state.
            for (const [name, value] of Object.entries(pluginChange.oldScope))
                if (
                    Object.prototype.hasOwnProperty.call(
                        pluginChange.newScope, name
                    ) &&
                    !isFunction(pluginChange.newScope[name])
                ) {
                    const propertyDescriptor = Object.getOwnPropertyDescriptor(
                        pluginChange.newScope, name
                    )
                    let isWritable = true
                    if (propertyDescriptor) {
                        isWritable = propertyDescriptor.writable !== false
                        if (propertyDescriptor.configurable && !isWritable)
                            Object.defineProperties(
                                pluginChange.newScope,
                                {[name]: {writable: true}}
                            )
                    }

                    try {
                        pluginChange.newScope[name] = value
                    } catch {
                        void log.warn(
                            'Could not update new constant value for',
                            `variable "${name}".`
                        )
                    }

                    if (!isWritable && propertyDescriptor?.configurable)
                        Object.defineProperties(
                            pluginChange.newScope, {[name]: {writable: false}}
                        )
                }

            pluginsWithChangedFiles.push(pluginChange.plugin)
        }

    return pluginsWithChangedFiles
}
/**
 * Checks for changed plugin configurations in given plugins and reloads them
 * if necessary (new timestamp).
 * @param plugins - List of plugins to search for updates in.
 * @param configurationPropertyNames - Property names to search for to use as
 * entry in plugin configuration file.
 * @returns A list with plugins which have a changed configurations.
 */
export const hotReloadConfigurationFile = async (
    plugins: Array<Plugin>, configurationPropertyNames: Array<string>
): Promise<Array<Plugin>> => {
    const pluginsWithChangedFiles: Array<Plugin> = []

    for (const plugin of plugins) {
        const timestamps: Array<number> = []
        let hasChanged = false
        for (const [index, filePath] of Object.entries(
            plugin.configurationFilePaths
        )) {
            const timestamp: number = (await stat(filePath)).mtime.getTime()

            if (
                plugin.configurationFileLoadTimestamps[Number(index)] <
                timestamp
            ) {
                void log.info(
                    `Determined updated file "${filePath}".`,
                    'Doing a reload.'
                )

                hasChanged = true
            }

            timestamps.push(timestamp)
        }

        plugin.configurationFileLoadTimestamps = timestamps

        if (!hasChanged)
            continue

        /*
            NOTE: All configuration files have to be combined again (as done
            initially in "load") since a single one only holds a part of the
            plugins configuration (e.g. "package.json" and
            "private-package.json"). They have to be loaded freshly since
            combining consumes their modification expressions.
        */
        const sourceConfigurations: Array<object> = []
        try {
            for (const filePath of plugin.configurationFilePaths)
                sourceConfigurations.push(
                    await loadFile(filePath, plugin.name)
                )
        } catch (error) {
            void log.warn(
                'Could not reload configuration files of plugin',
                `"${plugin.name}": ${represent(error)}. Using old one.`
            )

            continue
        }

        const {name, configuration} = combinePluginConfigurations(
            plugin.internalName,
            sourceConfigurations,
            configurationPropertyNames
        )

        plugin.configuration = configuration
        plugin.packageConfiguration = configuration[name].package

        void log.info(
            `Configuration files "${plugin.configurationFilePaths.join(
                '", "'
            )}" reloaded.`
        )

        pluginsWithChangedFiles.push(plugin)
    }

    return pluginsWithChangedFiles
}
/**
 * Checks for changed plugin file type in given plugins and reloads them if
 * necessary (timestamp has changed).
 * @param type - Plugin file type to search for updates.
 * @param target - Property name existing in plugin meta information objects
 * which should be updated.
 * @param plugins - List of plugins to search for updates in.
 * @returns A list with plugin changes.
 */
export const hotReloadFiles = async (
    type: 'api' | 'configuration',
    target: 'packageConfiguration' | 'scope',
    plugins: Array<Plugin>
): Promise<Array<PluginChange>> => {
    const pluginChanges: Array<PluginChange> = []
    for (const plugin of plugins)
        if (plugin[target]) {
            let index = 0

            for (const filePath of plugin[`${type}FilePaths`]) {
                const timestamp: number =
                    (await stat(filePath)).mtime.getTime()

                if (plugin[`${type}FileLoadTimestamps`][index] < timestamp) {
                    void log.info(
                        `Determined updated file "${filePath}".`,
                        'Doing a reload.'
                    )

                    const oldScope = plugin[target] as Mapping<unknown>

                    plugin[target] = await loadFile(
                        filePath, plugin.name, plugin[target]
                    ) as PackageConfiguration

                    void log.info(`File "${filePath}" reloaded.`)

                    pluginChanges.push({
                        newScope: plugin[target] as Mapping<unknown>,
                        oldScope,
                        plugin,
                        target
                    })
                }

                plugin[`${type}FileLoadTimestamps`][index] = timestamp

                index += 1
            }
        }

    return pluginChanges
}
/**
 * Combines given plugin configurations into one and returns a plugin specific
 * meta information object.
 * @param name - Name of the plugin.
 * @param configurations - Array of plugin configurations to combine.
 * @param propertyNames - Array of property names to consider in the
 * configuration.
 * @returns An object of plugin specific meta information.
 */
export const combinePluginConfigurations = (
    name: string,
    configurations: Array<object>,
    propertyNames: Array<string> = ['webNode']
): {
    name: string
    configuration: EvaluateablePartialConfiguration
} => {
    const packageConfiguration: PackageConfiguration = {}

    for (const configuration of configurations)
        extend(
            true,
            /*
                NOTE: Source and target configuration got modified. While the
                target configuration receives the modifications the source
                configuration will lose their modification expressions
                therefore we can use the source configuration afterward to
                extend the target configuration.
            */
            modifyObject(packageConfiguration, configuration),
            configuration
        )

    name = packageConfiguration.webNodeInternalName || name

    return {
        name,
        configuration: loadConfiguration(
            name,
            packageConfiguration,
            propertyNames
        )
    }
}
/**
 * Extends given configuration object with given plugin specific ones and
 * returns a plugin specific meta information object.
 * @param name - Name of plugin to extend.
 * @param internalName - Internal name of plugin to extend.
 * @param plugins - List of all yet determined plugin information.
 * @param metaConfiguration - Configuration file configuration.
 * @param pluginPath - Path to given plugin.
 * @param encoding - Encoding to use to read and write from child process's.
 * @returns An object of plugin specific meta information.
 */
export const load = async (
    name: string,
    internalName: string,
    plugins: Mapping<Plugin>,
    metaConfiguration: MetaPluginConfiguration,
    pluginPath: string,
    encoding: Encoding = 'utf8'
): Promise<Plugin> => {
    const configurationFilePaths: Array<string> =
        await gatherConfigurationFilePaths(
            pluginPath, metaConfiguration.fileNames
        )

    const sourceConfigurations: Array<object> = []
    for (const filePath of configurationFilePaths)
        sourceConfigurations.push(await loadFile(filePath, name))

    const {
        name: resolvedInternalName,
        configuration
    } = combinePluginConfigurations(
        internalName, sourceConfigurations, metaConfiguration.propertyNames
    )

    const apiFilePaths: Array<string> = ['index.js']
    if (Object.keys(configuration[resolvedInternalName].package).length) {
        if (configuration[resolvedInternalName].package.main)
            apiFilePaths[0] = configuration[resolvedInternalName].package.main

        return await loadAPI(
            apiFilePaths,
            pluginPath,
            name,
            resolvedInternalName,
            plugins,
            encoding,
            configuration,
            configurationFilePaths
        )
    }

    return await loadAPI(
        apiFilePaths,
        pluginPath,
        name,
        resolvedInternalName,
        plugins,
        encoding
    )
}
/**
 * Checks whether given file can be executed by the current user.
 * @param filePath - Path to the file to check.
 * @returns A promise resolving to a boolean indicating whether given file is
 * executable.
 */
export const isExecutable = async (filePath: string): Promise<boolean> => {
    try {
        await access(filePath, constants.X_OK)

        return true
    } catch {
        return false
    }
}
/**
 * Creates a function callable by plugin api which calls the corresponding
 * plugin scope method.
 * @param plugins - To search for plugin scope in.
 * @param name - Name of plugin to search for.
 * @returns A function which calls the corresponding plugin scope method.
 */
export const createNativeAPIFactory = (
    plugins: Mapping<Plugin>, name: string
) =>
    (state: FirstParameter<APIFunction>, ...parameters: Array<unknown>) => {
        if (plugins[name].scope && state.hook in plugins[name].scope)
            return (
                plugins[name].scope as
                    unknown as
                    Mapping<APIFunction>
            )[state.hook](state, ...parameters)

        throw new Error(
            `NotImplemented: API method "${state.hook}" is not ` +
            `implemented in plugin "${name}".`
        )
    }
/**
 * Creates a function callable by plugin api which runs given executable. The
 * executable gets the hook name and all additional parameters (JSON encoded)
 * as arguments and the current data (JSON encoded) via standard input. It has
 * to print a JSON object to standard output. Its "result" property is used
 * as return value. A "status" of 404 indicates a not implemented hook, any
 * other status from 400 on indicates an error described by an optional
 * "message" property. Without an error status a given "message" is logged.
 * @param filePath - Path to the executable to run.
 * @param name - Name of corresponding plugin to use for proper error
 * messages.
 * @param encoding - Encoding to use to read and write from child process.
 * @returns A function which runs the given executable.
 */
export const createExecutableAPIFactory = (
    filePath: string, name: string, encoding: Encoding = 'utf8'
) =>
    (
        {data, hook}: {data?: unknown, hook: string},
        ...parameters: Array<unknown>
    ): unknown => {
        const childProcessResult: SpawnSyncReturns<string> =
            spawnChildProcessSync(
                filePath,
                [
                    hook,
                    ...parameters.map((item: unknown): string =>
                        // NOTE: "undefined" is not representable in JSON.
                        item === undefined ? 'null' : JSON.stringify(item)
                    )
                ],
                {
                    cwd: process.cwd(),
                    encoding,
                    env: process.env,
                    input: data === undefined ? 'null' : JSON.stringify(data),
                    // NOTE: Let error output reach the user directly.
                    stdio: ['pipe', 'pipe', 'inherit']
                }
            )

        if (childProcessResult.error)
            throw childProcessResult.error

        if (childProcessResult.status !== 0)
            throw new Error(
                `API executable "${filePath}" of plugin "${name}" exited ` +
                `with code ${String(childProcessResult.status)} during hook ` +
                `"${hook}".`
            )

        let response: unknown
        try {
            response = JSON.parse(childProcessResult.stdout)
        } catch (error) {
            throw new Error(
                `API executable "${filePath}" of plugin "${name}" did not ` +
                `return valid JSON during hook "${hook}": ` +
                represent(error),
                {cause: error}
            )
        }

        if (!isPlainObject(response))
            throw new Error(
                `API executable "${filePath}" of plugin "${name}" has to ` +
                `return a JSON object during hook "${hook}".`
            )

        const {message, result, status} = response as {
            message?: string
            result?: unknown
            status?: number
        }

        if (status === 404)
            throw new Error(
                `NotImplemented: API method "${hook}" is not implemented ` +
                `in plugin "${name}".`
            )

        if (typeof status === 'number' && status >= 400)
            throw new Error(
                `API executable "${filePath}" of plugin "${name}" ` +
                `responded with status ${String(status)} during hook ` +
                `"${hook}"` + (message ? `: ${message}` : '.')
            )

        if (message)
            void log.info(`Plugin "${name}" during hook "${hook}": ${message}`)

        return result
    }
/**
 * Load given plugin api file in given path and generates a plugin specific
 * data structure with useful meta information.
 * @param relativeFilePaths - Paths to file to load relatively from given
 * plugin path.
 * @param pluginPath - Path to plugin directory.
 * @param name - Plugin name to use for proper error messages.
 * @param internalName - Internal plugin name to use for proper error messages.
 * @param plugins - List of plugins to search for trigger callbacks in.
 * @param encoding - Encoding to use to read and write from child process.
 * @param configuration - Plugin specific configurations.
 * @param configurationFilePaths - Plugin specific configuration file paths.
 * @returns Plugin meta information object.
 */
export const loadAPI = async (
    relativeFilePaths: Array<string>,
    pluginPath: string,
    name: string,
    internalName: string,
    plugins: Mapping<Plugin>,
    encoding: Encoding = 'utf8',
    configuration: EvaluateablePartialConfiguration | null = null,
    configurationFilePaths: Array<string> = []
): Promise<Plugin> => {
    let filePath: string = resolve(pluginPath, relativeFilePaths[0])
    if (!(await isFile(filePath))) {
        /*
            Determine entry file if given one does not exist: Any JavaScript
            or executable file can serve as api file. Files named "index" or
            "main" are preferred.
        */
        const configurationFileNames: Array<string> =
            configurationFilePaths.map((filePath: string): string =>
                basename(filePath)
            )
        for (const fileName of (await readdir(pluginPath)).sort()) {
            const candidate: string = resolve(pluginPath, fileName)
            if (
                configurationFileNames.includes(fileName) ||
                !(await isFile(candidate)) ||
                !(
                    fileName.endsWith('.js') ||
                    await isExecutable(candidate)
                )
            )
                continue

            filePath = candidate

            if (['index', 'main'].includes(
                basename(fileName, extname(fileName))
            ))
                break
        }
    }

    let api: APIFunction | null = null
    let nativeAPI = false
    if (
        configuration &&
        /*
            NOTE: Check if a webNode plugin configuration is available
            indicating a backend responsibility for api file.

            NOTE: One key is always there representing the whole package
            configuration.
        */
        (
            Object.keys(configuration).length > 1 ||
            Object.prototype.hasOwnProperty.call(
                configuration, internalName
            ) &&
            Object.keys(configuration[internalName]).length > 1
        ) &&
        await isFile(filePath)
    )
        if (filePath.endsWith('.js')) {
            nativeAPI = true
            api = createNativeAPIFactory(plugins, name)
        } else
            // NOTE: Any executable file can represent an api.
            api = createExecutableAPIFactory(filePath, name, encoding)

    const pluginConfiguration: EvaluateablePartialConfiguration =
        configuration ?? {[internalName]: {package: {}}}
    const hasPluginConfiguration: boolean =
        Object.prototype.hasOwnProperty.call(
            pluginConfiguration, internalName
        )

    const scope =
        (plugins[name] as Plugin | undefined) ?
            plugins[name].scope :
            (nativeAPI ? await loadFile(filePath, name) : null)

    return {
        api,
        apiFileLoadTimestamps:
            api ? [(await stat(filePath)).mtime.getTime()] : [],
        apiFilePaths: api ? [filePath] : [],

        configuration: pluginConfiguration,
        configurationFilePaths,
        configurationFileLoadTimestamps: await Promise.all(
            configurationFilePaths.map(
                async (filePath: string): Promise<number> =>
                    (await stat(filePath)).mtime.getTime()
            )
        ),

        dependencies:
            hasPluginConfiguration &&
            pluginConfiguration[internalName].dependencies ?
                pluginConfiguration[internalName].dependencies :
                [],

        internalName,
        name,

        packageConfiguration: hasPluginConfiguration ?
            pluginConfiguration[internalName].package :
            {},

        path: pluginPath,

        scope
    }
}
/**
 * Loads plugin specific configuration object.
 * @param name - Property name where to inject resolved configuration into
 * global one.
 * @param packageConfiguration - Plugin specific package configuration object.
 * @param configurationPropertyNames - Property names to search for to use as
 * entry in plugin configuration file.
 * @returns Determined configuration object.
 */
export const loadConfiguration = (
    name: string,
    packageConfiguration: PackageConfiguration,
    configurationPropertyNames: Array<string>
): EvaluateablePartialConfiguration => {
    /*
        No plugin specific configuration found. Only provide package
        configuration.
        Removing comments (default key prefix to delete is "#").
    */
    const packageConfigurationCopy: PackageConfiguration =
        removeKeyPrefixes(copy(packageConfiguration))

    const result: EvaluateablePartialConfiguration = {
        [name]: {package: packageConfigurationCopy}
    }

    for (const propertyName of configurationPropertyNames)
        if (packageConfiguration[propertyName as 'webNode']) {
            extend(
                true,
                result,
                packageConfiguration[propertyName as 'webNode'] as
                    EvaluateablePartialConfiguration
            )

            /*
                NOTE: We should break the cycle here to avoid endless loops
                when traversing this data structure.
            */
            delete result[name].package[propertyName as 'webNode']

            break
        }

    return result
}
/**
 * Loads given plugin configurations into global configuration.
 * @param plugins - Topological sorted list of plugins to check for
 * configurations.
 * @param configuration - Global configuration to extend with.
 * @returns Updated given configuration object.
 */
export const loadConfigurations = (
    plugins: Array<Plugin>, configuration: Configuration
): Promise<Configuration> => {
    /*
        First clear current configuration content key by key to let old top
        level configuration object instance untouched.
    */
    for (const key of Object.keys(configuration))
        delete configuration[key]
    extend(configuration, copy(baseConfiguration))

    for (const plugin of plugins)
        if (Object.prototype.hasOwnProperty.call(plugin, 'configuration')) {
            const pluginConfiguration: EvaluateablePartialConfiguration =
                copy(plugin.configuration)

            extend(
                true,
                modifyObject(configuration, pluginConfiguration),
                /*
                    NOTE: Should be resolved via preceding
                    "object.modifyObject" call.
                */
                pluginConfiguration as Configuration
            )

            /*
                NOTE: We apply provided runtime configuration after each plugin
                specific configuration set to give runtime configuration always
                the highest priority when resolving intermediate configuration
                states.
            */
            if (configuration.core.runtimeConfiguration)
                extend(
                    true,
                    configuration,
                    configuration.core.runtimeConfiguration as
                        Configuration
                )
        }

    // NOTE: Remove comments (keys like "#" or "#1").
    removeKeyPrefixes(configuration)

    return evaluateConfiguration(
        configuration as RecursiveEvaluateable<Configuration>
    ) as Promise<Configuration>
}
/**
 * Gathers all existing configuration file paths for given plugin path and
 * file names.
 * @param pluginPath - Path to the plugin directory.
 * @param fileNames - List of configuration file names to check.
 * @returns A list of existing configuration file paths.
 */
export const gatherConfigurationFilePaths = async (
    pluginPath: string, fileNames: Array<string>
) => {
    const result: Array<string> = []
    for (const fileName of fileNames) {
        const filePath: string = resolve(pluginPath, fileName)

        if (await isFile(filePath))
            result.push(filePath)
    }

    return result.sort()
}
/**
 * Load given api file path and returns exported scope.
 * @param filePath - Path to file to load.
 * @param name - Plugin name to use for proper error messages.
 * @param fallbackScope - Scope to return if an error occurs during loading.
 * If a "null" is given an error will be thrown.
 * @param doLogging - Enables logging.
 * @returns Exported api file scope.
 */
export const loadFile = async (
    filePath: string,
    name: string,
    fallbackScope: null | object = null,
    doLogging = true
): Promise<object> => {
    const options: {with?: {type: string}} = {}
    if (extname(filePath) === '.json')
        options.with = {type: 'json'}

    let scope: object | undefined
    try {
        scope = await import(
            /* webpackIgnore: true */
            `${filePath}?timestamp=${String(Date.now())}`, options
        ) as object
    } catch (error) {
        if (fallbackScope) {
            scope = fallbackScope

            if (doLogging)
                void log.warn(
                    `Couldn't load new api plugin file "${filePath}" for`,
                    `plugin "${name}": ${represent(error)}. Using`,
                    'fallback one.'
                )
        } else
            throw new Error(
                `Couldn't load plugin file "${filePath}" for plugin ` +
                `"${name}": ${represent(error)}`,
                {cause: error}
            )
    }

    if (
        Object.prototype.hasOwnProperty.call(scope, 'default') &&
        (scope as {default?: object}).default
    )
        return (scope as {default: object}).default

    return scope
}
/**
 * Extends given configuration object with all plugin specific ones and returns
 * a topological sorted list of plugins with plugins specific meta information
 * stored.
 * @param configuration - Configuration object to extend and use.
 * @returns A topological sorted list of plugins objects.
 */
export const loadAll = async (configuration: Configuration): Promise<{
    configuration: Configuration
    plugins: Array<Plugin>
}> => {
    const plugins: Mapping<Plugin> = {}

    for (const [name, plugin] of Object.entries(PLUGIN_PRELOADER)) {
        const pluginConfigurations =
            ([] as Array<PackageConfiguration>).concat(
                plugin.configurations || []
            )
        const {name: internalName, configuration: pluginConfiguration} =
            combinePluginConfigurations(
                plugin.name || name,
                pluginConfigurations,
                configuration.core.plugin.configuration.propertyNames
            )

        const hasPluginConfiguration: boolean =
            Object.prototype.hasOwnProperty.call(
                pluginConfiguration, internalName
            )

        plugins[name] = {
            api: createNativeAPIFactory(plugins, name),
            apiFileLoadTimestamps: plugin.scope ? [0] : [],
            apiFilePaths: plugin.scope ? [''] : [],

            configuration: pluginConfiguration,
            configurationFilePaths:
                pluginConfigurations.map(() => ''),
            configurationFileLoadTimestamps:
                pluginConfigurations.map(() => 0),

            dependencies:
                hasPluginConfiguration &&
                pluginConfiguration[internalName].dependencies ?
                    pluginConfiguration[internalName].dependencies :
                    [],

            internalName,
            name,

            packageConfiguration:
                hasPluginConfiguration ?
                    pluginConfiguration[internalName].package :
                    {},

            path: '',

            scope: plugin.scope || {}
        }
    }
    /*
        Load main plugin configuration at first.

        NOTE: If application's main is this itself avoid loading it twice.
    */
    if (configuration.name !== 'web-node') {
        const {name} = configuration
        const internalName = determineInternalName(
            name,
            new RegExp(
                configuration.core.plugin.directories.external
                    .nameRegularExpressionPattern ??
                configuration.core.plugin.nameRegularExpressionPattern
            )
        )
        const pluginName = (
            configuration[internalName] as PluginConfiguration | undefined
        )?.package.name || name

        plugins[pluginName] = await load(
            pluginName,
            internalName,
            plugins,
            configuration.core.plugin.configuration,
            configuration.core.context.path,
            configuration.core.encoding
        )
    }

    for (const directory of Object.values(
        configuration.core.plugin.directories
    ))
        if (await isDirectory(directory.path)) {
            const compiledRegularExpression = new RegExp(
                directory.nameRegularExpressionPattern ??
                configuration.core.plugin.nameRegularExpressionPattern
            )

            for (const pluginName of await readdir(directory.path)) {
                if (!(compiledRegularExpression).test(pluginName))
                    continue

                const currentPluginPath: string =
                    resolve(directory.path, pluginName)
                if (Object.prototype.hasOwnProperty.call(plugins, pluginName)) {
                    plugins[pluginName].path = currentPluginPath
                    plugins[pluginName].configurationFilePaths =
                        await gatherConfigurationFilePaths(
                            currentPluginPath,
                            configuration.core.plugin.configuration.fileNames
                        )

                    continue
                }

                const internalName: string = determineInternalName(
                    pluginName, compiledRegularExpression
                )

                plugins[pluginName] = await load(
                    pluginName,
                    internalName,
                    plugins,
                    configuration.core.plugin.configuration,
                    currentPluginPath,
                    configuration.core.encoding
                )
            }
        }

    const temporaryPlugins: Mapping<Array<string>> = {}

    for (const plugin of Object.values(plugins)) {
        temporaryPlugins[plugin.internalName] = plugin.dependencies

        if (Object.prototype.hasOwnProperty.call(
            configuration.core.interDependencies, plugin.internalName
        ))
            for (const name of ([] as Array<string>).concat(
                configuration.core.interDependencies[
                    plugin.internalName
                ] as ConcatArray<string>
            ))
                if (!temporaryPlugins[plugin.internalName].includes(name))
                    temporaryPlugins[plugin.internalName].push(name)
    }

    const sortedPlugins: Array<Plugin> = []
    for (const pluginName of sortTopological(temporaryPlugins))
        for (const [name, plugin] of Object.entries(plugins))
            if ([plugin.internalName, name].includes(pluginName)) {
                sortedPlugins.push(plugin)

                break
            }

    configuration = await loadConfigurations(sortedPlugins, configuration)

    return {configuration, plugins: sortedPlugins}
}
/**
 * Transform a list of absolute paths respecting the application context.
 * @param configuration - Configuration object.
 * @param configuration.core - Sub configuration web-node.
 * @param configuration.core.context - Sub web-node context configurations.
 * @param configuration.core.context.path - Current web-nodes path.
 * @param locations - Locations to process.
 * @returns Given and processed locations.
 */
export const determineLocations = (
    {core: {context: {path: contextPath}}}: Configuration,
    locations: Array<string> | string = []
): Array<string> => {
    locations = ([] as Array<string>).concat(locations)

    return locations.length ?
        locations.map((location: string): string =>
            resolve(contextPath, location)
        ) :
        [contextPath]
}
/**
 * Checks whether given file path is in provided locations.
 * @param configuration - Configuration object.
 * @param plugins - List of active plugins.
 * @param filePath - Path to search for.
 * @param locations - Locations to search in.
 * @returns A boolean indicating whether given file path is in provided
 * locations.
 */
export const isInLocations = (
    configuration: Configuration,
    plugins: Array<Plugin>,
    filePath: string,
    locations: Array<string> | string
): boolean => {
    const pluginPaths: Array<string> =
        plugins.map((plugin: Plugin): string => plugin.path)

    for (const location of ([] as Array<string>).concat(locations))
        if (location.startsWith('/')) {
            if (filePath.startsWith(
                join(configuration.core.context.path, location)
            ))
                return true
        } else
            for (const pluginPath of pluginPaths)
                if (filePath.startsWith(resolve(pluginPath, location)))
                    return true

    return false
}

export const pluginAPI = {
    callStack,
    callStackSynchronous,

    determineInternalName,
    determineLocations,

    evaluateConfiguration,

    hotReloadAPIFile,
    hotReloadConfigurationFile,
    hotReloadFiles,

    isInLocations,

    load,
    loadAll,
    loadAPI,
    loadConfiguration,
    loadConfigurations,
    loadFile
} as const

export default pluginAPI
