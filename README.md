# HomeCine pour Home Assistant

Intégration qui ajoute un `media_player` par lecteur de **HomeCine-Serv** : lecture, pause,
suivant/précédent, position, volume, titre, artiste et pochette, en temps réel.

## Installation

1. Copier `custom_components/homecine` dans le dossier `config/custom_components/` de Home Assistant.
2. Redémarrer Home Assistant.
3. **Paramètres → Appareils et services → Ajouter une intégration → HomeCine**.

| Champ | Valeur |
|---|---|
| Adresse IP | celle de HomeCine-Serv, sans `http://` |
| Port de l'API | `3007` par défaut ; connexion au compte et pochettes |
| Port temps réel | port WebSocket, `8099` par défaut ; état et commandes |

Puis, au choix :

- **E-mail et mot de passe** : Home Assistant crée un jeton d'un an pour ce compte et ne garde pas
  le mot de passe. Supprimer l'intégration révoque le jeton. Un compte HomeCine dédié est conseillé.
- **Jeton déjà créé** : un jeton obtenu avec `POST /user/tokens`. Il n'est pas révoqué quand
  l'intégration est supprimée.

Il faut un HomeCine-Serv avec les jetons longue durée (`/user/tokens`). Quand le jeton expire ou est
révoqué, Home Assistant redemande un accès, avec le même choix.

## Page HomeCine

L'intégration ajoute **HomeCine** dans la barre latérale : bibliothèque de toutes les sources,
recherche, choix du lecteur, file d'attente et barre de lecture. Elle passe par la connexion de
Home Assistant (HTTPS, accès à distance, application mobile) : le jeton HomeCine ne va jamais au
navigateur.

- Une source ne joue que sur un lecteur de son type : la page choisit le bon toute seule, et le
  démarre s'il est arrêté.
- « J'aime » et playlists maison sont ceux du compte HomeCine utilisé par l'intégration.
- Tous les utilisateurs de Home Assistant y ont accès.
- L'égaliseur, les appareils et les réglages restent dans FrontHome.

## Limites

- La page ne montre que le premier serveur ajouté.

- Aléatoire et répétition : seulement pour les lecteurs dont le serveur donne l'état (FilePlayer).
- Connexion en `http://` et `ws://` seulement (pas de TLS) : le mot de passe
  et le jeton passent en clair, à garder sur le réseau local.

## Tests

```bash
docker run --rm -v "$PWD:/w" -w /w --entrypoint sh ghcr.io/home-assistant/home-assistant:stable \
  -c "pip install -q pytest-homeassistant-custom-component && python -m pytest -p no:cacheprovider"
```
