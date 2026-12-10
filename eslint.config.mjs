import js from "@eslint/js";
import mochaPlugin from "eslint-plugin-mocha";
import globals from "globals";

// Domain boundaries (docs/DOMAIN_MODULARIZATION_PLAN.md): files in src/domains/<A>/ may require
// another domain only through src/domains/<B>/public.js. Shared code lives in src/shared/.
const DOMAINS = ["access", "identity", "group", "topic", "ideation", "discussion", "comments", "votes", "activity"];
const domainBoundaryConfigs = DOMAINS.map((domain) => {
    const others = DOMAINS.filter((d) => d !== domain).join("|");
    const pattern = "^(\\.\\.\\/)+(" + others + ")\\/(?!public(\\.js)?$)";
    return {
        files: ["src/domains/" + domain + "/**/*.js"],
        rules: {
            "no-restricted-syntax": ["error", {
                selector: "CallExpression[callee.name='require'][arguments.0.value=/" + pattern + "/]",
                message: "Domain '" + domain + "' may only import other domains via their public.js (see docs/DOMAIN_MODULARIZATION_PLAN.md)."
            }]
        }
    };
});

export default [
    {
        ignores: ["**/node_modules/", "dist/", "build/", "coverage/", "public/uploads/", "actions-runner/", "docs/"]
    },
    js.configs.recommended,
    mochaPlugin.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: "commonjs",
            parserOptions: {
            },
            globals: {
                ...globals.node,
                ...globals.mocha,
                ...globals.jest,
                expect: "readonly",
                assert: "readonly",
                suite: "readonly",
                test: "readonly",
                suiteSetup: "readonly",
                suiteTeardown: "readonly",
                setup: "readonly",
                teardown: "readonly"
            }
        },
        rules: {
            "no-multi-spaces": ["error"],
            "mocha/no-setup-in-describe": "off",
            "mocha/no-mocha-arrows": "off",
            "mocha/consistent-spacing-between-blocks": "off",
            "no-unused-vars": ["warn", { "args": "after-used", "argsIgnorePattern": "^_", "varsIgnorePattern": "^_" }],
            "no-undef": "warn",
            "mocha/no-pending-tests": "off",
            "no-redeclare": "off",
            "no-var": "off",
            "no-useless-assignment": "off"
        }
    },
    {
        files: ["test/**/*.js"],
        rules: {
            "no-unused-vars": ["warn", { "vars": "local", "args": "none", "varsIgnorePattern": "^_" }]
        }
    },
    ...domainBoundaryConfigs,
    {
        files: ["routes/**/*.js"],
        rules: {
            "no-restricted-syntax": ["error", {
                selector: "CallExpression[callee.object.name='app'][callee.property.name='get'][arguments.0.value='models']",
                message: "Routes must not access models directly via app.get('models'); delegate to a domain service or query module (Phase 2 modularization rule)."
            }]
        }
    },
    {
        files: ["**/*.mjs"],
        languageOptions: {
            sourceType: "module"
        }
    }
];
