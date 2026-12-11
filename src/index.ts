// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
/** @module web-node */
'use strict'
/* !
    region header
    [Project page](https://tsickert.com/webNode)

    Copyright Torben Sickert (info["~at~"]tsickert.com) 16.12.2012

    License
    -------

    This library written by Torben Sickert stands under a creative commons
    naming 4.0 international license.
    See https://creativecommons.org/licenses/by/4.0/deed.de
    endregion
*/
export * from './configurator'
export * from './pluginAPI'
// region imports
import type {
    APIFunction,
    BaseState,
    ChangedConfigurationState,
    Configuration,
    Plugin, PluginPreloader,
    PluginPromises,
    ServicePromises,
    ServicePromisesState,
    Services,
    ServicesState
} from './type'

import {
    capitalize,
    copy,
    extend,
    isFunction,
    isObject,
    Logger,
    represent
} from 'clientnode'
import {realpath} from 'node:fs/promises'
import {constants as osConstants} from 'node:os'
import {fileURLToPath} from 'node:url'

import baseConfiguration from './configurator'
import pluginAPI, {
    callStack, callStackSynchronous, loadAll, PLUGIN_PRELOADER
} from './pluginAPI'
// endregion
export const log = new Logger({name: 'web-node'})

/**
 * Runs the "error" hook with given error state and logs (or re-throws in
 * debug mode) errors occurring during that hook.
 * @param state - State containing the error as data.
 * @returns Promise resolving when the error has been handled.
 */
const handleError = async (
    state: Omit<ServicePromisesState<Error>, 'hook' | 'pluginAPI'>
): Promise<void> => {
    try {
        await callStack<ServicePromisesState<Error>>(
            {...state, hook: 'error'}
        )
    } catch (error) {
        if (state.configuration.core.debug)
            throw error
        else
            await log.error(error)
    }
}
/**
 * Main entry point: loads configuration and plugins, starts all plugin
 * services, registers exit handlers and waits until all services have finished
 * before exiting the process.
 * @param pluginLoaderMapping - Additional plugin preloaders to register.
 * @returns Promise resolving when the application has been stopped.
 */
export const main = async (
    pluginLoaderMapping: PluginPreloader = {}
): Promise<void> => {
    extend(PLUGIN_PRELOADER, pluginLoaderMapping)

    // region load plugins
    const {configuration, plugins}: {
        configuration: Configuration
        plugins: Array<Plugin>
    } = await loadAll(copy(baseConfiguration))

    await callStack<BaseState>({
        configuration, data: undefined, hook: 'initialize', plugins
    })

    if (plugins.length)
        void log.info(
            'Loaded plugins: "' +
            plugins
                .map((plugin: Plugin): string => plugin.internalName)
                .join('", "') +
            '".'
        )

    const pluginsWithChangedConfiguration: Array<Plugin> =
        plugins.filter((plugin: Plugin): boolean => Boolean(
            plugin.configurationFilePaths.length
        ))

    for (const type of ['pre', 'post'] as const)
        await callStack<ChangedConfigurationState>({
            configuration,
            data: undefined,
            hook: `${type}ConfigurationLoaded`,
            plugins,
            pluginsWithChangedConfiguration
        })
    // endregion
    const services: Services = {}
    const servicePromises: ServicePromises = {}
    let shouldExitPromise: null | Promise<void> = null
    /**
     * Runs the "shouldExit" hook (to stop all services gracefully) once.
     * @returns Promise resolving when the hook has finished.
     */
    const triggerShouldExit = (): Promise<void> => {
        if (!shouldExitPromise)
            shouldExitPromise = (async (): Promise<void> => {
                try {
                    await callStack({
                        configuration,
                        data: undefined,
                        hook: 'shouldExit',
                        plugins,
                        servicePromises,
                        services
                    })
                } catch (error) {
                    await handleError({
                        configuration,
                        data: error as Error,
                        plugins,
                        servicePromises,
                        services
                    })
                }
            })()

        return shouldExitPromise
    }
    // NOTE: Set if the process should exit due to a signal.
    const exitState: {signalReturnCode: null | number} =
        {signalReturnCode: null}
    try {
        // region start services
        await callStack<ServicesState>({
            configuration,
            data: undefined,
            hook: 'preLoadService',
            plugins,
            services
        })

        for (const name of Object.keys(services))
            void log.info(`Service "${name}" initialized.`)

        for (const plugin of plugins)
            if (plugin.api) {
                await callStack<ServicesState>({
                    configuration,
                    data: undefined,
                    hook: `preLoad${capitalize(plugin.internalName)}Service`,
                    plugins,
                    services
                })

                let result: null | PluginPromises = null
                try {
                    result = await (plugin.api as APIFunction<
                        Promise<null | PluginPromises>
                    >)({
                        configuration,
                        hook: 'loadService',
                        pluginAPI,
                        plugins,
                        servicePromises,
                        services
                    })
                } catch (error) {
                    if (
                        !(
                            error as {message?: string} | null
                        )?.message?.startsWith(
                            'NotImplemented:'
                        )
                    )
                        throw new Error(
                            `Plugin "${plugin.internalName}" ` +
                            (
                                (plugin.internalName === plugin.name) ?
                                    '' :
                                    `(${plugin.name}) `
                            ) +
                            `throws: ${represent(error)} 'during asynchrone ` +
                            'hook "loadService".',
                            {cause: error}
                        )
                }

                if (result)
                    for (const [name, promise] of Object.entries(result))
                        if (isObject(promise) && 'then' in promise) {
                            void log.info(`Service "${name}" started.`)

                            servicePromises[name] = promise
                        } else
                            void log.info(`Service "${name}" loaded.`)

                await callStack({
                    configuration,
                    data: undefined,
                    hook: `postLoad${capitalize(plugin.internalName)}Service`,
                    plugins,
                    servicePromises,
                    services
                })
            }

        await callStack({
            configuration,
            data: undefined,
            hook: 'postLoadService',
            plugins,
            servicePromises,
            services
        })
        // endregion
        // region register close handler
        let finished = false
        /**
         * Runs the "exit" hook (in reversed plugin order) once when the
         * process exits.
         */
        const exitHandler = (): void => {
            if (!finished)
                callStackSynchronous({
                    configuration,
                    data: undefined,
                    hook: 'exit',
                    plugins: plugins.slice().reverse(),
                    servicePromises,
                    services
                })

            finished = true
        }
        process.on('exit', exitHandler)
        /*
            NOTE: Listening to signals prevents node from exiting, so stop all
            services gracefully and exit afterward. A second signal exits
            right away.
        */
        /**
         * Stops all services and exits with the conventional return code of
         * given signal.
         * @param signal - Received signal.
         */
        const signalHandler = (signal: NodeJS.Signals): void => {
            const returnCode: number =
                128 + (osConstants.signals[signal] as number | undefined ?? 0)

            if (exitState.signalReturnCode !== null)
                process.exit(returnCode)

            exitState.signalReturnCode = returnCode

            void log.info(`Got signal "${signal}": stopping all services.`)

            void triggerShouldExit().then((): void => {
                process.exit(returnCode)
            })
        }
        for (const signal of ['SIGINT', 'SIGQUIT', 'SIGTERM'] as const)
            process.on(signal, signalHandler)
        /*
            NOTE: Listening to uncaught exceptions prevents node from exiting,
            so report and exit.
        */
        process.on('uncaughtException', (error: Error): void => {
            console.error('Uncaught exception:', error)

            process.exit(1)
        })

        let cancelTriggered = false

        /*
            NOTE: "setRawMode" is only available when the input is provided by
            a TTY and not as direct stream from stdin.

            NOTE: Access property via string to avoid lint error
            "@typescript-eslint/unbound-method".
        */
        // eslint-disable-next-line @typescript-eslint/unbound-method
        if (isFunction(process.stdin['setRawMode']))
            process.stdin.setRawMode(true)
        process.stdin.resume()
        process.stdin.setEncoding(configuration.core.encoding)
        process.stdin.on('data', (key: string): void => {
            void (async (): Promise<void> => {
                if (key === '\u0003') {
                    if (cancelTriggered)
                        await log.warn('Stopping ungracefully.')
                    else {
                        cancelTriggered = true

                        void log.info(
                            'You have requested to shut down all services. A',
                            'second request will force to stop ungracefully.'
                        )

                        await triggerShouldExit()
                    }

                    process.exit()
                }

                process.stdout.write(key)
            })()
        })
        // endregion
        let serviceFailed = false
        try {
            await Promise.all(
                Object.keys(servicePromises)
                    .map((name: string): Promise<unknown> =>
                        servicePromises[name]
                    )
            )
        } catch (error) {
            // NOTE: A crashed service stops all others and fails the process.
            serviceFailed = true

            await handleError({
                configuration,
                data: error as Error,
                plugins,
                servicePromises,
                services
            })
            await log.error('A service has crashed:', error)
        }

        await triggerShouldExit()

        process.exit(serviceFailed ? 1 : exitState.signalReturnCode ?? 0)
    } catch (error) {
        await handleError({
            configuration,
            data: error as Error,
            plugins,
            servicePromises,
            services
        })

        await triggerShouldExit()

        if (configuration.core.debug)
            throw error

        // NOTE: Exiting right away would drop the not yet written message.
        await log.error(error)

        process.exit(1)
    }
}

export const isMainModulePositiveCalls = {value: 0}
/*
    NOTE: Neither "import.meta.main" nor "import.meta.url" cannot be used
    directly since bundlers replace them with a compile time constant
    referencing the build environments file location.
*/
/**
 * Determines whether given file is the script the current process has been
 * started with.
 * @param filename - File to check, defaults to this module's file.
 * @param onlyOnce - Indicates whether only the first positive check should
 * return "true".
 * @returns A promise resolving to a boolean indicating whether given file is
 * the main module.
 */
export const isMainModule = async (
    filename?: string, onlyOnce = true
): Promise<boolean> => {
    if (
        onlyOnce && isMainModulePositiveCalls.value > 0 ||
        process.argv.length < 2
    )
        return false

    if (!filename)
        filename = fileURLToPath(import.meta.url)

    /*
        NOTE: Both locations have to be resolved since the executable is
        usually linked into a package managers binary folder.
    */
    try {
        if ((await realpath(process.argv[1])) === (await realpath(filename))) {
            isMainModulePositiveCalls.value += 1

            return true
        }
    } catch {
        // Ignore error.
    }

    return false
}

export default main
