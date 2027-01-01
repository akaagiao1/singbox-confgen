# Professional workspace design
Goal: give the existing sing-box config generator a modern technical workspace without changing its behavior.
Approaches: cosmetic-only restyle would leave cramped navigation; rebuilding the generator would risk regressions. Chosen: preserve existing React/Base UI components and callbacks, restyle tokens and visual shell, and make the editor responsive.
Design: neutral light/dark surfaces, blue primary actions, consistent 8px rhythm, thin borders and restrained shadows. Keep cow-cat as a small identity mark. Desktop uses left section navigation, middle scrollable editor and sticky right live JSON preview; tablet uses horizontal section navigation and split preview; mobile preserves the existing preview sheet and scrollable navigation.
Non-goals: no new features, dependencies, network requests, changes to configuration generated, import/export/validation/storage behavior, security/CSP, existing controls, or platform compatibility.
