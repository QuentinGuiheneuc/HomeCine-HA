# HomeCine pour Home Assistant

Intégration qui ajoute un `media_player` par lecteur de **HomeCine-Serv** : lecture, pause,
suivant/précédent, position, volume, titre, artiste et pochette, en temps réel. Et un capteur
marche/arrêt par service du serveur.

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
- **Jeton déjà créé** : dans FrontHome, avec un compte administrateur, **Settings → Members →
  Add user** (ou **Edit** sur un compte existant), puis le bouton **Home Assistant**. Le jeton, valable
  un an, n'est montré qu'une fois. Aucun droit n'est à cocher. Un compte neuf n'a ni Spotify ni Deezer
  tant qu'on ne lui prête pas un compte de musique. Supprimer l'intégration ne révoque pas ce jeton :
  utiliser **Révoquer** dans la même page, qui coupe aussi les autres sessions du compte.

Il faut un HomeCine-Serv avec les jetons longue durée (`/user/tokens`). Quand le jeton expire ou est
révoqué, Home Assistant redemande un accès, avec le même choix.

## Services du serveur

Un `binary_sensor` par service (Snapcast, VBAN, Bluetooth, DLNA, Sendspin), par exemple
`binary_sensor.homecine_snapcast` : « on » en marche, « off » arrêté. Il suit le serveur en 5 à 10 s.

- Pour une alerte, déclencher sur **de : `on`, vers : `off`**. Un service désactivé exprès dans
  HomeCine passe aussi à « off ».
- VBAN est « off » dès qu'aucun flux n'est lancé. Bluetooth « on » dit seulement que le serveur l'a démarré.
- Serveur arrêté ou en train de démarrer : les capteurs sont indisponibles, pas « off ».
- Il faut un HomeCine-Serv qui annonce ses services (`RES.Services`, 27/12/2026) ; sinon, aucun capteur.

## Page HomeCine

L'intégration ajoute **HomeCine** dans la barre latérale : bibliothèque de toutes les sources,
recherche, choix du lecteur, file d'attente et barre de lecture. Elle passe par la connexion de
Home Assistant (HTTPS, accès à distance, application mobile) : le jeton HomeCine ne va jamais au
navigateur.

- Une source ne joue que sur un lecteur de son type : la page choisit le bon toute seule, et le
  démarre s'il est arrêté.
- « J'aime », playlists maison et comptes de musique sont ceux du compte HomeCine utilisé par
  l'intégration, ou ceux qu'on lui prête. Une source fermée à ce compte n'apparaît pas.
- Aléatoire : le bouton passe d'éteint à aléatoire, puis à **intelligent** (étoiles) sur YouTube,
  SoundCloud et Deezer : tous les trois titres, HomeCine en glisse un qui ressemble aux vôtres,
  marqué « Suggestion ».
- Le cœur d'un titre, dans une liste, l'ajoute aux « J'aime » ou l'en retire sans le lancer. Pour
  retirer, il faut un HomeCine-Serv du 31/12/2026 ou plus récent.
- Tous les utilisateurs de Home Assistant y ont accès.
- Modification des lecteurs, Bluetooth du serveur, SendSpin, commandes et administration restent dans
  FrontHome.

### Lecteurs

État, démarrage et arrêt, sortie, égaliseur, compte et configuration de chaque lecteur.

- Créer, modifier ou supprimer un lecteur reste dans FrontHome. Le droit « lecteurs » permet
  d'exécuter du code sur le serveur : ne pas l'accorder au jeton de Home Assistant.

### Snapcast

Groupes, son joué, volumes (groupe et enceinte), nom, routage des canaux, enceintes hors ligne.

- Le volume d'un groupe bouge ses enceintes en proportion : les écarts entre elles restent.
- Pour un nouveau groupe : choisir « Seul, à part » sur une enceinte, puis y déplacer les autres.
- « Restaurer » remet les groupes, noms, flux et volumes enregistrés par HomeCine.

### Si un titre ne s'entend pas

Après « Lecture », la page vérifie que le lecteur avance vraiment et qu'une enceinte Snapcast allumée
l'écoute. Sinon, elle dit ce qui bloque, au bout de 15 secondes au plus.

### Appareils

Volumes, coupures et canaux de chaque appareil en ligne. Sa fiche donne : infos, volume de chaque
source, récepteur VBAN, sortie et carte son, Bluetooth, écran, batterie et clients Snapcast.

- Ajouter un appareil et régler ALSA (bus, zones, PCM) restent dans FrontHome.

### VBAN

Diffusion vers les haut-parleurs choisis, et configurations : son reçu, haut-parleurs, canaux.

- « Diffuser » dit quels haut-parleurs n'ont pas répondu.
- Modifier une configuration en crée une nouvelle, puis efface l'ancienne : son numéro change.

### Égaliseur

Bandes et effets par canal, et salle de réverbération, pour chaque profil existant.

- Les bandes partent avec « Enregistrer ». Les effets s'appliquent tout de suite.
- Les bandes « plage gain » et « passe-bande » se règlent ici, mais s'ajoutent dans FrontHome.
- Créer un profil, les presets et les layouts restent dans FrontHome.

### Visuels

Les 11 visuels de FrontHome (Relief, Barres, Spectrogramme 3D…), dessinés sur le son en cours,
par canal ou combinés.

- Il faut Snapcast : un lecteur qui n'y envoie pas son son n'a pas de visuel. Flux PCM ou FLAC.
- Home Assistant relaie le flux audio entier, seulement tant que la page Visuels est affichée.
  Dans Snapcast, il apparaît comme un client « HomeCine-HA », à laisser hors des groupes d'enceintes.
- Un seul écran à la fois par compte HomeCine, FrontHome compris : le dernier ouvert prend la main.

## Limites

- La page ne montre que le premier serveur ajouté.
- Spotify : « Lecture » reprend ce qui attend sur le lecteur, sinon la dernière musique du compte de
  l'intégration. Si ce compte joue déjà ailleurs, HomeCine refuse et dit où : choisir un titre pour
  le lancer ici.

- Aléatoire et répétition : seulement pour les lecteurs dont le serveur donne l'état (FilePlayer).
- Connexion en `http://` et `ws://` seulement (pas de TLS) : le mot de passe
  et le jeton passent en clair, à garder sur le réseau local.

## Tests

```bash
docker run --rm -v "$PWD:/w" -w /w --entrypoint sh ghcr.io/home-assistant/home-assistant:stable \
  -c "pip install -q pytest-homeassistant-custom-component && python -m pytest -p no:cacheprovider"
node --test tests/eq.test.mjs
```
