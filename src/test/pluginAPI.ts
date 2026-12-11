// #!/usr/bin/env babel-node
// -*- coding: utf-8 -*-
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
import type {Encoding, Mapping, ThenParameter} from 'clientnode'

import type {
    Configuration,
    EvaluateablePartialConfiguration,
    PackageConfiguration,
    Plugin,
    PluginConfiguration
} from '../type'

import {copy, mask, removeKeyPrefixes} from 'clientnode'
import {
    testEach,
    testEachResolvedPromise,
    testEachResolvedPromiseAgainstResolvedPromise
} from 'clientnode/test-helper'
import {mkdtemp, rm as remove, stat, writeFile} from 'fs/promises'
import {tmpdir} from 'os'
import {join, resolve} from 'path'

import {describe, expect, jest, test} from '@jest/globals'

import configuration from '../configurator'
import {
    callStack,
    callStackSynchronous,
    combinePluginConfigurations,
    createExecutableAPIFactory,
    createNativeAPIFactory,
    determineInternalName,
    determineLocations,
    evaluateConfiguration,
    gatherConfigurationFilePaths,
    hotReloadAPIFile,
    hotReloadConfigurationFile,
    hotReloadFiles,
    isInLocations,
    load,
    loadAPI,
    loadConfiguration,
    loadConfigurations,
    loadFile,
    log
} from '../pluginAPI'
// endregion
const dummyPluginPath: string =
    resolve(configuration.core.context.path, 'src/test/dummyPlugin')
// region tests
describe('pluginAPI', (): void => {
    const testConfiguration: Configuration = copy(configuration)

    testEachResolvedPromise<typeof callStack>(
        'callStack',
        callStack,

        [
            undefined,
            {
                configuration: testConfiguration,
                data: undefined,
                hook: 'test',
                plugins: []
            }
        ],
        [
            null,
            {
                configuration: testConfiguration,
                data: null,
                hook: 'test',
                plugins: []
            }
        ],
        [
            {},
            {
                configuration: testConfiguration,
                data: {},
                hook: 'test',
                plugins: []
            }
        ],
        [
            ['some data'],
            {
                configuration: testConfiguration,
                data: {},
                hook: 'test',
                plugins: [{
                    api: () => Promise.resolve(['some data'])
                } as unknown as Plugin]
            }
        ],
        // Each plugin gets the data modified by the previous ones.
        [
            ['a', 'b'],
            {
                configuration: testConfiguration,
                data: [],
                hook: 'test',
                plugins: ['a', 'b'].map((item: string): Plugin => ({
                    api: ({data}: {data: Array<string>}) =>
                        Promise.resolve([...data, item])
                }) as unknown as Plugin)
            }
        ]
    )
    testEach<typeof callStackSynchronous>(
        'callStackSynchronous',
        callStackSynchronous,

        [
            undefined,
            {
                configuration: testConfiguration,
                data: undefined,
                hook: 'test',
                plugins: []
            }
        ],
        [
            undefined,
            {
                configuration: testConfiguration,
                data: undefined,
                hook: 'test',
                plugins: []
            }
        ],
        [
            {},
            {
                configuration: testConfiguration,
                data: {},
                hook: 'test',
                plugins: []
            }
        ],
        [
            ['some data'],
            {
                configuration: testConfiguration,
                data: {},
                hook: 'test',
                plugins: [{
                    api: () => ['some data']
                } as unknown as Plugin]
            }
        ],
        // Each plugin gets the data modified by the previous ones.
        [
            ['a', 'b'],
            {
                configuration: testConfiguration,
                data: [],
                hook: 'test',
                plugins: ['a', 'b'].map((item: string): Plugin => ({
                    api: ({data}: {data: Array<string>}) => [...data, item]
                }) as unknown as Plugin)
            }
        ]
    )
    testEach<typeof combinePluginConfigurations>(
        'combinePluginConfigurations',
        combinePluginConfigurations,

        [{name: 'a', configuration: {a: {package: {}}}}, 'a', []],
        [
            {name: 'a', configuration: {a: {package: {b: 1, c: 2}}}},
            'a',
            [{b: 1}, {c: 2}]
        ],
        // Later configurations overwrite earlier ones.
        [
            {name: 'a', configuration: {a: {package: {b: {c: 2, d: 3}}}}},
            'a',
            [{b: {c: 1, d: 3}}, {b: {c: 2}}]
        ],
        // Configured internal name and plugin configuration is respected.
        [
            {
                name: 'b',
                configuration: {
                    b: {package: {webNodeInternalName: 'b'}, c: 1}
                } as unknown as EvaluateablePartialConfiguration
            },
            'a',
            [{webNodeInternalName: 'b'}, {webNode: {b: {c: 1}}}]
        ],
        // Custom property names are taken into account.
        [
            {
                name: 'a',
                configuration: {a: {package: {}, c: 1}} as
                    unknown as
                    EvaluateablePartialConfiguration
            },
            'a',
            [{custom: {a: {c: 1}}}],
            ['custom']
        ]
    )
    test('createNativeAPIFactory', (): void => {
        const plugins = {
            a: {
                scope: {
                    test: (...parameters: Array<unknown>) => parameters
                }
            } as unknown as Plugin,
            b: {scope: null} as unknown as Plugin
        }
        const state = {hook: 'test'} as unknown as Parameters<
            ReturnType<typeof createNativeAPIFactory>
        >[0]

        expect(createNativeAPIFactory(plugins, 'a')(state, 2))
            .toStrictEqual([state, 2])
        expect((): unknown => createNativeAPIFactory(plugins, 'a')(
            {...state, hook: 'missing'}
        )).toThrow(
            'NotImplemented: API method "missing" is not implemented in ' +
            'plugin "a".'
        )
        expect((): unknown => createNativeAPIFactory(plugins, 'b')(state))
            .toThrow('NotImplemented')
    })
    test('createExecutableAPIFactory', async (): Promise<void> => {
        const directoryPath: string =
            await mkdtemp(join(tmpdir(), 'web-node-test-'))
        const filePath: string = join(directoryPath, 'api')

        /*
            Responds depending on given hook to cover all possible outcomes.
            Echoes given parameters and data back as result.
        */
        await writeFile(
            filePath,
            `#!/usr/bin/env node
            const [hook, ...parameters] = process.argv.slice(2)
            let input = ''
            process.stdin.on('data', (chunk) => {
                input += chunk
            })
            process.stdin.on('end', () => {
                if (hook === 'crash')
                    process.exit(3)

                const responses = {
                    failing: {message: 'Broken.', status: 500},
                    informing: {message: 'Done.', result: 1},
                    invalid: 'no json',
                    missing: {status: 404},
                    primitive: 2,
                    test: {
                        result: {
                            data: JSON.parse(input),
                            parameters: parameters.map(JSON.parse)
                        },
                        status: 200
                    }
                }
                process.stdout.write(
                    hook === 'invalid' ?
                        responses.invalid :
                        JSON.stringify(responses[hook])
                )
            })
            `.replace(/^ +/gm, ''),
            {mode: 0o755}
        )

        try {
            const api = createExecutableAPIFactory(filePath, 'a')
            const state = {data: {a: 1}, hook: 'test'} as unknown as
                Parameters<typeof api>[0]

            expect(api(state, 2, 'b'))
                .toStrictEqual({data: {a: 1}, parameters: [2, 'b']})
            expect((): unknown => api({...state, hook: 'missing'})).toThrow(
                'NotImplemented: API method "missing" is not implemented in ' +
                'plugin "a".'
            )
            expect((): unknown => api({...state, hook: 'failing'}))
                .toThrow('status 500 during hook "failing": Broken.')

            const info = jest.spyOn(log, 'info').mockImplementation(
                (): Promise<void> => Promise.resolve()
            )
            try {
                expect(api({...state, hook: 'informing'})).toStrictEqual(1)
                expect(info).toHaveBeenCalledWith(
                    'Plugin "a" during hook "informing": Done.'
                )
            } finally {
                info.mockRestore()
            }

            expect((): unknown => api({...state, hook: 'invalid'}))
                .toThrow('did not return valid JSON')
            expect((): unknown => api({...state, hook: 'primitive'}))
                .toThrow('has to return a JSON object')
            expect((): unknown => api({...state, hook: 'crash'}))
                .toThrow('exited with code 3')
            expect((): unknown => createExecutableAPIFactory(
                join(directoryPath, 'missing'), 'a'
            )(state)).toThrow('ENOENT')
        } finally {
            await remove(directoryPath, {force: true, recursive: true})
        }
    })
    testEach<typeof determineInternalName>(
        'determineInternalName',
        determineInternalName,

        ['', '', /^.+$/],
        ['hans', 'hans', /^.+$/],
        ['haNs', 'ha-ns', /^.+$/],
        ['ha', 'ha-ns', /^([a-z][a-z]).+$/]
    )
    testEachResolvedPromise<typeof evaluateConfiguration>(
        'evaluateConfiguration',
        evaluateConfiguration,

        [{}, {}],
        [{a: {package: {}}}, {a: {package: {}}}],
        [{a: {a: 3}}, {a: {__evaluate__: '{a: 2 + 1}'}}],
        [{a: {b: 3}}, {a: {b: {__evaluate__: '2 + 1'}}}],
        [
            {a: {package: {b: {__evaluate__: '2 + 1'}}}},
            {a: {package: {b: {__evaluate__: '2 + 1'}}}}
        ],
        [
            {a: {b: 3, package: {b: {__evaluate__: '2 + 1'}}}},
            {a: {
                b: {__evaluate__: '2 + 1'},
                package: {b: {__evaluate__: '2 + 1'}}
            }}
        ]
    )
    testEachResolvedPromise<typeof gatherConfigurationFilePaths>(
        'gatherConfigurationFilePaths',
        gatherConfigurationFilePaths,

        [[], dummyPluginPath, []],
        [
            [],
            dummyPluginPath,
            ['missing.json']
        ],
        // Only existing files are returned in sorted order.
        [
            [
                resolve(dummyPluginPath, 'index.ts'),
                resolve(dummyPluginPath, 'package.json')
            ],
            dummyPluginPath,
            ['package.json', 'missing.json', 'index.ts']
        ]
    )
    testEachResolvedPromise<typeof hotReloadAPIFile>(
        'hotReloadAPIFile',
        hotReloadAPIFile,

        [[], []]
    )
    test(
        'hotReloadAPIFile migrates old scope state',
        async (): Promise<void> => {
            const directoryPath: string =
                await mkdtemp(join(tmpdir(), 'web-node-test-'))
            const apiFilePath: string = join(directoryPath, 'index.mjs')

            try {
                await writeFile(
                    apiFilePath,
                    `const scope = {
                        counter: 0,
                        method: () => 'new'
                    }
                    Object.defineProperty(scope, 'constant', {
                        configurable: true, value: 0, writable: false
                    })
                    export default scope`
                )

                /**
                 * Dummy plugin scope method to be replaced by hot reloading.
                 * @returns The string "old".
                 */
                const oldMethod = () => 'old'
                const plugin = {
                    apiFileLoadTimestamps: [0],
                    apiFilePaths: [apiFilePath],
                    name: 'dummy',
                    scope: {
                        constant: 1,
                        counter: 2,
                        method: oldMethod,
                        onlyOld: 3
                    }
                } as unknown as Plugin

                expect(await hotReloadAPIFile([plugin])).toStrictEqual([plugin])

                const scope = plugin.scope as unknown as Mapping<unknown>
                // State is migrated but new functions are kept.
                expect(scope.counter).toStrictEqual(2)
                expect(scope.constant).toStrictEqual(1)
                expect(Object.getOwnPropertyDescriptor(scope, 'constant'))
                    .toHaveProperty('writable', false)
                expect((scope.method as () => string)()).toStrictEqual('new')
                expect(scope).not.toHaveProperty('onlyOld')

                // Nothing has changed since last reload.
                expect(await hotReloadAPIFile([plugin])).toStrictEqual([])
            } finally {
                await remove(directoryPath, {force: true, recursive: true})
            }
        }
    )
    testEachResolvedPromise<typeof hotReloadConfigurationFile>(
        'hotReloadConfigurationFile',
        hotReloadConfigurationFile,

        [[], [], []]
    )
    test(
        'hotReloadConfigurationFile combines all configuration files',
        async (): Promise<void> => {
            const directoryPath: string =
                await mkdtemp(join(tmpdir(), 'web-node-test-'))
            const packageFilePath: string =
                join(directoryPath, 'package.json')
            const privatePackageFilePath: string =
                join(directoryPath, 'private-package.json')

            try {
                await writeFile(
                    packageFilePath,
                    JSON.stringify({webNode: {dummy: {a: 1}}})
                )
                await writeFile(
                    privatePackageFilePath,
                    JSON.stringify({webNode: {dummy: {secret: 'b'}}})
                )

                const plugin = {
                    configuration: {},
                    configurationFileLoadTimestamps: [
                        // Only "package.json" has been changed.
                        0,
                        (await stat(privatePackageFilePath)).mtime.getTime()
                    ],
                    configurationFilePaths:
                        [packageFilePath, privatePackageFilePath],
                    internalName: 'dummy',
                    name: 'dummyPlugin',
                    packageConfiguration: {}
                } as unknown as Plugin

                expect(await hotReloadConfigurationFile([plugin], ['webNode']))
                    .toStrictEqual([plugin])
                expect(plugin.configuration).toStrictEqual(
                    {dummy: {a: 1, package: {}, secret: 'b'}}
                )
                expect(await hotReloadConfigurationFile([plugin], ['webNode']))
                    .toStrictEqual([])
            } finally {
                await remove(directoryPath, {force: true, recursive: true})
            }
        }
    )
    testEachResolvedPromise<typeof hotReloadFiles>(
        'hotReloadFiles',
        hotReloadFiles,

        [[], 'api', 'scope', []]
    )
    test.each([
        [
            {
                api: null,
                apiFileLoadTimestamps: [],
                apiFilePaths: [
                    resolve(dummyPluginPath, 'index.js')
                ],

                configurationFileLoadTimestamps: [],
                configurationFilePaths: [],

                dependencies: [],

                internalName: 'dummy',
                name: 'dummy',

                path: dummyPluginPath,

                scope: null
            } as unknown as Plugin,
            'dummy',
            'dummy',
            {},
            {fileNames: ['package.json'], propertyNames: ['webNode']},
            dummyPluginPath
        ]
    ])(
        `%p === load('%s', '%s', %p, %p, '%s')`,
        async (
            expected: Plugin, ...parameters: Parameters<typeof load>
        ): Promise<void> => {
            const packageConfiguration =
                (await import('./dummyPlugin/package.json')).default

            expected.configuration = {
                dummy: {
                    package: mask(
                        packageConfiguration, {exclude: {webNode: true}}
                    ) as PackageConfiguration
                },
                ...packageConfiguration.webNode
            } as
                unknown as
                EvaluateablePartialConfiguration
            expected.packageConfiguration =
                expected.configuration.dummy.package

            let plugin: Plugin | undefined
            try {
                plugin = await load(...parameters)
            } catch (error) {
                console.error(error)
            }

            if (plugin) {
                expect(plugin.scope).toHaveProperty('test')

                plugin.api = null
                plugin.scope = null

                plugin.apiFileLoadTimestamps = []
                if (Object.prototype.hasOwnProperty.call(
                    plugin, 'configuration'
                ))
                    delete plugin.configuration.package
                plugin.configurationFilePaths = []
                plugin.configurationFileLoadTimestamps = []

                expect(plugin).toStrictEqual(expected)
            }
        }
    )
    test.each([
        [
            {
                api: null,
                apiFileLoadTimestamps: [],
                apiFilePaths: [
                    resolve(dummyPluginPath, 'index.js')
                ],

                configuration: {
                    a: {a: 2} as unknown as PluginConfiguration,
                    dummy: {package: {b: 3}}
                },
                configurationFileLoadTimestamps: [],
                configurationFilePaths: [
                    resolve(dummyPluginPath, 'package.json')
                ],

                dependencies: [],

                internalName: 'dummy',
                name: 'dummyPlugin',

                packageConfiguration: {b: 3},

                path: dummyPluginPath,

                scope: null
            },
            ['index.js'],
            dummyPluginPath,
            'dummyPlugin',
            'dummy',
            {},
            /*
                eslint-disable @typescript-eslint/no-unnecessary-type-assertion
            */
            'utf8' as Encoding,
            /*
                eslint-enable @typescript-eslint/no-unnecessary-type-assertion
            */
            {
                a: {a: 2} as unknown as PluginConfiguration,
                dummy: {package: {b: 3}}
            },
            [
                resolve(dummyPluginPath, 'package.json')
            ]
        ]
    ])(
        '%p === loadAPI(%p, ...)',
        async (
            expected: ThenParameter<ReturnType<typeof loadAPI>>,
            ...parameters: Parameters<typeof loadAPI>
        ): Promise<void> => {
            let plugin: Plugin | undefined
            try {
                plugin = await loadAPI(...parameters)
            } catch (error) {
                console.error(error)
            }

            if (plugin) {
                plugin.api = null

                expect(plugin.scope).toHaveProperty('test')

                plugin.scope = null

                plugin.apiFileLoadTimestamps = []
                plugin.configurationFileLoadTimestamps = []
                expect(plugin).toStrictEqual(expected)
            }
        }
    )
    test(
        'loadAPI determines missing api file',
        async (): Promise<void> => {
            const directoryPath: string =
                await mkdtemp(join(tmpdir(), 'web-node-test-'))
            const pluginConfiguration = {
                a: {b: 1, package: {}}
            } as unknown as EvaluateablePartialConfiguration
            /**
             * Loads the "missing.js" api of a dummy plugin located in the
             * test directory.
             * @returns Promise resolving to the loaded api information.
             */
            const load = (): ReturnType<typeof loadAPI> => loadAPI(
                ['missing.js'],
                directoryPath,
                'a',
                'a',
                {},
                'utf8',
                pluginConfiguration,
                [join(directoryPath, 'package.json')]
            )

            try {
                await writeFile(join(directoryPath, 'package.json'), '{}')
                await writeFile(join(directoryPath, 'readme.md'), '# A')

                // Neither JavaScript nor executable files are ignored.
                expect((await load()).api).toBeNull()

                await writeFile(join(directoryPath, 'run'), '', {mode: 0o755})
                expect((await load()).apiFilePaths)
                    .toStrictEqual([join(directoryPath, 'run')])

                await writeFile(
                    join(directoryPath, 'a.js'), 'export const a = 1'
                )
                await writeFile(
                    join(directoryPath, 'main.js'), 'export const b = 2'
                )
                await writeFile(
                    join(directoryPath, 'z.js'), 'export const c = 3'
                )
                // Files named "index" or "main" are preferred.
                const plugin = await load()
                expect(plugin.apiFilePaths)
                    .toStrictEqual([join(directoryPath, 'main.js')])
                expect(plugin.scope).toHaveProperty('b', 2)
            } finally {
                await remove(directoryPath, {force: true, recursive: true})
            }
        }
    )
    testEach<typeof loadConfiguration>(
        'loadConfiguration',
        loadConfiguration,

        // No package or application configuration exists.
        [{a: {package: {}}}, 'a', {}, []],
        // No application but package configuration exists.
        [{a: {package: {a: 2}}}, 'a', {a: 2}, []],
        /*
            Application and package configuration exists but application
            configuration is not object and will be interpreted as package
            configuration either.
        */
        [{a: {package: {a: 2, b: 3}}}, 'a', {a: 2, b: 3}, []],
        // Application and package configuration exists.
        [
            {
                a: {package: {b: 3}},
                value: {a: 2} as unknown as PluginConfiguration
            },
            'a',
            {a: {value: {a: 2}}, b: 3},
            ['a']
        ],
        /*
            Application and package configuration exists because existing
            application configuration is not and object.
        */
        [
            {a: {package: {b: 3}}, value: 2 as unknown as PluginConfiguration},
            'a',
            {a: {value: 2}, b: 3},
            ['a', 'b']
        ],
        [
            {a: {package: {b: 3}}, value: 2 as unknown as PluginConfiguration},
            'a',
            {a: {value: 2}, b: 3},
            ['z', 'a', 'b']
        ],
        [
            {a: {package: {a: 2}}, value: 3 as unknown as PluginConfiguration},
            'a',
            {a: 2, b: {value: 3}},
            ['b', 'a']
        ]
    )
    // NOTE: Loaded configurations do not contain comments.
    const expectedConfiguration: Configuration =
        removeKeyPrefixes(copy(configuration))
    testEachResolvedPromise<typeof loadConfigurations>(
        'loadConfigurations',
        loadConfigurations,

        [expectedConfiguration, [], {} as unknown as Configuration],
        [expectedConfiguration, [], {a: 2} as unknown as Configuration],
        [
            {a: {a: 2}, ...expectedConfiguration} as unknown as Configuration,
            [{configuration: {a: {a: 2}}} as unknown as Plugin],
            {} as unknown as Configuration
        ],
        // Comments are removed.
        [
            {a: {a: 2}, ...expectedConfiguration} as unknown as Configuration,
            [
                {
                    configuration: {a: {'#': 'Comment.', a: 2, '#1': 'Too.'}}
                } as unknown as Plugin
            ],
            {} as unknown as Configuration
        ]
    )
    testEachResolvedPromiseAgainstResolvedPromise<typeof loadFile>(
        'loadFile',
        loadFile,

        [
            import('./dummyPlugin/package.json', {with: {type: 'json'}})
                .then((module) => module.default),
            resolve(dummyPluginPath, 'package.json'),
            'dummy',
            null,
            false
        ],
        [Promise.resolve({a: 2}), 'unknown', 'dummy', {a: 2}, false]
    )
    testEach<typeof determineLocations>(
        'determineLocations',
        determineLocations,

        [[''], {core: {context: {path: ''}}} as Configuration, []],
        [
            ['path/to/context'],
            {core: {context: {path: 'path/to/context'}}} as Configuration,
            []
        ],
        [['/a'], {core: {context: {path: ''}}} as Configuration, ['/a']],
        [
            [resolve(__dirname, '/a')],
            {core: {context: {path: __dirname}}} as Configuration,
            ['/a']
        ]
    )
    testEach<typeof isInLocations>(
        'isInLocations',
        isInLocations,

        [false, {core: {context: {path: ''}}} as Configuration, [], '', []],
        [
            true,
            {core: {context: {path: ''}}} as Configuration,
            [],
            '/a',
            ['/a']
        ],
        [
            true,
            {core: {context: {path: ''}}} as Configuration,
            [{path: '/a'} as Plugin],
            '/a',
            ['/a']
        ],
        [
            false,
            {core: {context: {path: ''}}} as Configuration,
            [{path: '/b'} as Plugin],
            '',
            ['/a']
        ],
        [
            true,
            {core: {context: {path: ''}}} as Configuration,
            [{path: ''} as Plugin],
            '/b/a/c',
            ['/b/a']
        ]
    )
})
// endregion
