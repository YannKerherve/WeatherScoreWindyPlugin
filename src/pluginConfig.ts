import type { ExternalPluginConfig } from '@windy/interfaces';

export default {
    name: 'windy-plugin-wscore',
    version: '1.0.0',
    title: 'WeatherScore',
    icon: '💨',
    description: 'Gives the best model to be used at sea according to real live data from stations all around the world. See project and create account on weatherscore.fr',
    author: 'Yann Kerhervé - ENSM',
    repository: '',
    desktopUI: 'embedded',
    mobileUI: 'embedded',
    desktopWidth: 340,
    className: 'wscore',
} satisfies ExternalPluginConfig;

