// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  modules: [
    '@nuxt/eslint',
    '@nuxt/ui',
    '@nuxt/content',
    '@nuxt/hints',
    // '@scalar/nuxt',
    '@websideproject/nuxt-auto-api', // Load auto-api first to expose hook
    './modules/base', // Registers users, posts, comments
    './modules/blog', // Registers articles, categories, tags
    './modules/api-tokens', // Registers apiKeys for token auth demo
    './modules/recipes', // Registers notes (schema presets, soft delete) for the recipes demo
    '@websideproject/nuxt-auto-admin' // Auto-generate admin UI
  ],

  devtools: {
    enabled: true
  },

  css: ['~/assets/css/main.css'],

  routeRules: {
    '/': { prerender: true }
  },

  compatibilityDate: '2025-01-15',

  nitro: {
    experimental: {
      openAPI: true
    }
  },

  vite: {
    define: {
      // Report every hydration mismatch in production builds too (attributes and classes are otherwise not
      // checked): the screenshot suite fails on them, since a mismatched page renders differently run to run.
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'true'
    }
  },

  autoAdmin: {
    prefix: '/admin',
    // Dashboard widgets: numbers, bars and the latest records, read through the API with the caller's permissions
    dashboard: {
      widgets: [
        { type: 'stat', resource: 'articles', label: 'Articles' },
        { type: 'stat', resource: 'articles', label: 'Published', filter: { published: true } },
        { type: 'stat', resource: 'posts', label: 'Posts' },
        { type: 'stat', resource: 'comments', label: 'Comments' },
        { type: 'chart', resource: 'posts', label: 'Posts per author', groupBy: 'userId' },
        { type: 'activity', resource: 'articles', label: 'Latest articles' }
      ]
    },
    branding: {
      title: 'Auto Admin Demo',
      logo: '/logo-auto-admin.svg',
      favicon: '/logo-auto-admin.svg'
    },
    permissions: {
      // 'disable' = show buttons/sidebar items but disable them (default)
      // 'hide' = completely hide buttons/sidebar items when no permission
      unauthorizedButtons: 'disable',
      unauthorizedSidebarItems: 'hide'
    },
    ui: {
      // How to open resource edit/view forms
      // 'modal' = Open in modal/drawer overlay (good for quick edits, default)
      // 'page' = Navigate to dedicated page (good for complex forms with M2M relations)
      editMode: 'page',
      viewMode: 'modal'
    },
    // Import is off by default; on here so the demo (and its screenshots) show it
    features: {
      import: true
    },
    resources: {
      users: {
        displayName: 'Users',
        icon: 'i-heroicons-user-group',
        group: 'Base Resources',
        order: 1
      },
      posts: {
        displayName: 'Posts',
        // `author.name` is a relation: the list includes `author` and shows its name
        listFields: ['id', 'title', 'author.name', 'published', 'createdAt'],
        icon: 'i-heroicons-document-text',
        group: 'Base Resources',
        order: 2
      },
      comments: {
        displayName: 'Comments',
        icon: 'i-heroicons-chat-bubble-left',
        group: 'Base Resources',
        order: 3
      },
      articles: {
        displayName: 'Articles',
        icon: 'i-heroicons-newspaper',
        group: 'Blog',
        order: 1
        // M2M fields (categories, tags) are automatically detected and injected! 🎉
        // The junction tables (articleCategories, articleTags) are not resources, so they are not in the sidebar.
        // No manual configuration needed!

        // Optional: Override regular field widgets if desired
        // formFields: {
        //   edit: [
        //     { name: 'title', widget: 'TextInput', required: true },
        //     { name: 'slug', widget: 'TextInput', required: true },
        //     { name: 'content', widget: 'TextareaInput' },
        //     { name: 'published', widget: 'CheckboxInput' },
        //     { name: 'authorId', widget: 'RelationSelect', label: 'Author', options: { resource: 'users', displayField: 'name' } },
        //
        //     // ⚠️ MANUAL M2M CONFIGURATION (only needed for overrides) ⚠️
        //     // Uncomment these to manually configure M2M fields
        //     // (overrides auto-detection)
        //     //
        //     // {
        //     //   name: 'categories',
        //     //   label: 'Article Categories', // Custom label
        //     //   widget: 'MultiRelationSelect',
        //     //   help: 'Select categories for this article', // Custom help text
        //     //   options: {
        //     //     resource: 'categories',
        //     //     displayField: 'name',
        //     //     // Optional: Specify junction config (only if non-standard)
        //     //     junctionTable: 'articleCategories',
        //     //     junctionLeftKey: 'articleId',
        //     //     junctionRightKey: 'categoryId',
        //     //   }
        //     // },
        //     // {
        //     //   name: 'tags',
        //     //   label: 'Tags',
        //     //   widget: 'MultiRelationSelect',
        //     //   options: {
        //     //     resource: 'tags',
        //     //     displayField: 'name',
        //     //   }
        //     // }
        //   ]
        // }
      },
      categories: {
        displayName: 'Categories',
        icon: 'i-heroicons-folder',
        group: 'Blog',
        order: 2
      },
      tags: {
        displayName: 'Tags',
        icon: 'i-heroicons-tag',
        group: 'Blog',
        order: 3
      },
      apiKeys: {
        displayName: 'API Keys',
        icon: 'i-heroicons-key',
        group: 'Auth',
        order: 1
      },
      notes: {
        displayName: 'Notes',
        icon: 'i-heroicons-pencil-square',
        group: 'Recipes',
        order: 1
      }

      // ✅ Junction tables (articleCategories, articleTags) are found through their foreign keys without being
      // registered, so they never show up here. A junction you DO register is detected and hidden.

      // ⚠️ MANUAL JUNCTION TABLE CONFIGURATION (only needed for overrides) ⚠️
      // Uncomment these ONLY if you need to override auto-detection:
      //
      // Force a table to be hidden from sidebar (even if not detected as junction):
      // articleCategories: {
      //   type: 'junction'
      // },
      // articleTags: {
      //   type: 'junction'
      // },
      //
      // Force a junction-like table to show in sidebar (override auto-detection):
      // orderItems: {
      //   type: 'resource',  // Show in sidebar despite matching junction pattern
      //   displayName: 'Order Items',
      //   icon: 'i-heroicons-shopping-cart',
      // }
    },
    customPages: [
      {
        name: 'analytics',
        label: 'Analytics',
        path: 'analytics',
        icon: 'i-heroicons-chart-bar',
        group: 'Management',
        order: 1
      },
      {
        name: 'reports',
        label: 'Reports',
        path: 'reports',
        icon: 'i-heroicons-document-chart-bar',
        group: 'Management',
        order: 2
      },
      {
        name: 'settings',
        label: 'Settings',
        path: 'settings',
        icon: 'i-heroicons-cog-6-tooth',
        order: 999,
        // Shown and opened only for callers the API lets update users ('<resource>:<action>'; an array needs ALL)
        permissions: 'users:update'
      }
    ]
  },

  autoApi: {
    prefix: '/api',
    database: {
      client: 'better-sqlite3'
    },
    // Plugins: file exports an array of AutoApiPlugin instances
    // Full closure and import support (no serialization limitations)
    plugins: '~/server/autoapi-plugins',
    // Purge trash past each resource's softDelete.retentionDays every night (Nitro scheduled task)
    trashPurge: { schedule: '0 3 * * *' },
    // Posts have an organizationId, but the demo's blog is public: everyone reads every organization's
    multiTenancy: { excludedResources: ['posts'] },
    pagination: {
      default: 'offset',
      defaultLimit: 20,
      maxLimit: 100
    },
    // ================================================================================
    // M2M (Many-to-Many) Configuration
    // ================================================================================
    // Junctions are detected from their foreign keys (`.references()`); tables without foreign keys fall back to
    // naming patterns. Configure a relation explicitly (junctionTable / leftKey / rightKey) when neither works,
    // or set autoDetect: false to allow only the relations listed below.
    // ================================================================================

    m2m: {
      // ─────────────────────────────────────────────────────────────────────────────
      // AUTO-DETECTION ENABLED
      // ─────────────────────────────────────────────────────────────────────────────
      // Auto-detects junction tables based on schema structure:
      // - No standalone 'id' column (composite primary key)
      // - Exactly 2 foreign keys, to two resources (article_categories → articles, categories)
      // - The junction itself does not have to be a registered resource

      autoDetect: true,

      // Optional: Override auto-detected settings for specific relations
      relations: {
        articles: {
          categories: {
            label: 'Categories',
            help: 'Select categories for this article',
            displayField: 'name'
          },
          tags: {
            label: 'Tags',
            help: 'Add relevant tags to help organize this article',
            displayField: 'name'
          }
        }
      }
    }
  },

  eslint: {
    config: {
      stylistic: {
        commaDangle: 'never',
        braceStyle: '1tbs'
      }
    }
  }
})
