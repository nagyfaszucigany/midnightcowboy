import { installWorkspacePackages, runWorkspaceCommandRemote } from './workspaceApi';
import type { WorkspaceFile } from '../types/workspace';

const PYTHON_STDLIB = new Set([
  '__future__',
  '__main__',
  '_thread',
  'abc',
  'aifc',
  'argparse',
  'array',
  'ast',
  'asynchat',
  'asyncio',
  'asyncore',
  'atexit',
  'audioop',
  'base64',
  'bdb',
  'binascii',
  'binhex',
  'bisect',
  'builtins',
  'bz2',
  'calendar',
  'cgi',
  'cgitb',
  'chunk',
  'cmath',
  'cmd',
  'code',
  'codecs',
  'codeop',
  'collections',
  'colorsys',
  'compileall',
  'concurrent',
  'configparser',
  'contextlib',
  'contextvars',
  'copy',
  'copyreg',
  'cProfile',
  'crypt',
  'csv',
  'ctypes',
  'curses',
  'dataclasses',
  'datetime',
  'dbm',
  'decimal',
  'difflib',
  'dis',
  'distutils',
  'doctest',
  'email',
  'encodings',
  'ensurepip',
  'enum',
  'errno',
  'faulthandler',
  'fcntl',
  'filecmp',
  'fileinput',
  'fnmatch',
  'fractions',
  'ftplib',
  'functools',
  'gc',
  'getopt',
  'getpass',
  'gettext',
  'glob',
  'graphlib',
  'grp',
  'gzip',
  'hashlib',
  'heapq',
  'hmac',
  'html',
  'http',
  'idlelib',
  'imaplib',
  'imghdr',
  'importlib',
  'inspect',
  'io',
  'ipaddress',
  'itertools',
  'json',
  'keyword',
  'lib2to3',
  'linecache',
  'locale',
  'logging',
  'lzma',
  'mailbox',
  'mailcap',
  'marshal',
  'math',
  'mimetypes',
  'mmap',
  'modulefinder',
  'msilib',
  'msvcrt',
  'multiprocessing',
  'netrc',
  'nis',
  'nntplib',
  'numbers',
  'operator',
  'optparse',
  'os',
  'ossaudiodev',
  'pathlib',
  'pdb',
  'pickle',
  'pickletools',
  'pipes',
  'pkgutil',
  'platform',
  'plistlib',
  'poplib',
  'posix',
  'posixpath',
  'pprint',
  'profile',
  'pstats',
  'pty',
  'pwd',
  'py_compile',
  'pyclbr',
  'pydoc',
  'pydoc_data',
  'pyexpat',
  'queue',
  'quopri',
  'random',
  're',
  'readline',
  'reprlib',
  'resource',
  'rlcompleter',
  'runpy',
  'sched',
  'secrets',
  'select',
  'selectors',
  'shelve',
  'shlex',
  'shutil',
  'signal',
  'site',
  'smtpd',
  'smtplib',
  'sndhdr',
  'socket',
  'socketserver',
  'spwd',
  'sqlite3',
  'ssl',
  'stat',
  'statistics',
  'string',
  'stringprep',
  'struct',
  'subprocess',
  'sunau',
  'symtable',
  'sys',
  'sysconfig',
  'syslog',
  'tabnanny',
  'tarfile',
  'telnetlib',
  'tempfile',
  'termios',
  'test',
  'textwrap',
  'threading',
  'time',
  'timeit',
  'tkinter',
  'token',
  'tokenize',
  'tomllib',
  'trace',
  'traceback',
  'tracemalloc',
  'tty',
  'turtle',
  'turtledemo',
  'types',
  'typing',
  'unicodedata',
  'unittest',
  'urllib',
  'uu',
  'uuid',
  'venv',
  'warnings',
  'wave',
  'weakref',
  'webbrowser',
  'winreg',
  'winsound',
  'wsgiref',
  'xdrlib',
  'xml',
  'xmlrpc',
  'zipapp',
  'zipfile',
  'zipimport',
  'zlib',
  'zoneinfo',
]);

const PYTHON_IMPORT_TO_DISTRIBUTION: Record<string, string> = {
  PIL: 'pillow',
  cv2: 'opencv-python-headless',
  bs4: 'beautifulsoup4',
  yaml: 'pyyaml',
  sklearn: 'scikit-learn',
  skimage: 'scikit-image',
  skopt: 'scikit-optimize',
  Crypto: 'pycryptodome',
  Cryptodome: 'pycryptodomex',
  jwt: 'pyjwt',
  dotenv: 'python-dotenv',
  dateutil: 'python-dateutil',
  magic: 'python-magic',
  OpenSSL: 'pyopenssl',
  serial: 'pyserial',
  usb: 'pyusb',
  gi: 'pygobject',
  wx: 'wxpython',
  flask_restful: 'flask-restful',
  flask_sqlalchemy: 'flask-sqlalchemy',
  flask_cors: 'flask-cors',
  flask_jwt_extended: 'flask-jwt-extended',
  flask_login: 'flask-login',
  flask_migrate: 'flask-migrate',
  flask_socketio: 'flask-socketio',
  flask_wtf: 'flask-wtf',
  flask_bcrypt: 'flask-bcrypt',
  flask_caching: 'flask-caching',
  flask_compress: 'flask-compress',
  flask_mail: 'flask-mail',
  flask_restx: 'flask-restx',
  flask_admin: 'flask-admin',
  flask_session: 'flask-session',
  pydantic_settings: 'pydantic-settings',
  psycopg: 'psycopg',
  psycopg2: 'psycopg2-binary',
  MySQLdb: 'mysqlclient',
  pymysql: 'pymysql',
  aiomysql: 'aiomysql',
  asyncpg: 'asyncpg',
  pymongo: 'pymongo',
  motor: 'motor',
  botocore: 'botocore',
  googleapiclient: 'google-api-python-client',
  google_auth_oauthlib: 'google-auth-oauthlib',
  google: 'google-api-python-client',
  google_genai: 'google-genai',
  genai: 'google-genai',
  websocket: 'websocket-client',
  lxml: 'lxml',
  html5lib: 'html5lib',
  PIL_Image: 'pillow',
  skimage_io: 'scikit-image',
  statsmodels: 'statsmodels',
  torchvision: 'torchvision',
  torchaudio: 'torchaudio',
  keras: 'keras',
  keras_cv: 'keras-cv',
  jax: 'jax',
  flax: 'flax',
  optax: 'optax',
  onnx: 'onnx',
  onnxruntime: 'onnxruntime',
  numba: 'numba',
  dask: 'dask',
  xarray: 'xarray',
  networkx: 'networkx',
  igraph: 'igraph',
  librosa: 'librosa',
  soundfile: 'soundfile',
  pydub: 'pydub',
  moviepy: 'moviepy',
  imageio: 'imageio',
  pyzbar: 'pyzbar',
  qrcode: 'qrcode',
  reportlab: 'reportlab',
  docx: 'python-docx',
  openpyxl: 'openpyxl',
  xlrd: 'xlrd',
  xlsxwriter: 'xlsxwriter',
  pptx: 'python-pptx',
  pdfplumber: 'pdfplumber',
  PyPDF2: 'pypdf2',
  pypdf: 'pypdf',
  fitz: 'pymupdf',
  jinja2: 'jinja2',
  mako: 'mako',
  bleach: 'bleach',
  validators: 'validators',
  typer: 'typer',
  tqdm: 'tqdm',
  colorama: 'colorama',
  tabulate: 'tabulate',
  loguru: 'loguru',
  structlog: 'structlog',
  sentry_sdk: 'sentry-sdk',
  prometheus_client: 'prometheus-client',
  hypothesis: 'hypothesis',
  faker: 'faker',
  factory: 'factory-boy',
  freezegun: 'freezegun',
  responses: 'responses',
  httpretty: 'httpretty',
  coverage: 'coverage',
  firebase_admin: 'firebase-admin',
  supabase: 'supabase',
  twilio: 'twilio',
  stripe: 'stripe',
  slack_sdk: 'slack-sdk',
  discord: 'discord.py',
  telegram: 'python-telegram-bot',
  telebot: 'pytelegrambotapi',
  aiogram: 'aiogram',
  pyrogram: 'pyrogram',
  tweepy: 'tweepy',
  praw: 'praw',
  feedparser: 'feedparser',
  geopy: 'geopy',
  shapely: 'shapely',
  geopandas: 'geopandas',
  folium: 'folium',
  rasterio: 'rasterio',
  pyproj: 'pyproj',
  fiona: 'fiona',
  simplejson: 'simplejson',
  orjson: 'orjson',
  ujson: 'ujson',
  msgpack: 'msgpack',
  toml: 'toml',
  tomlkit: 'tomlkit',
  ruamel: 'ruamel.yaml',
  pygments: 'pygments',
  markupsafe: 'markupsafe',
  itsdangerous: 'itsdangerous',
  passlib: 'passlib',
  bcrypt: 'bcrypt',
  argon2: 'argon2-cffi',
  nacl: 'pynacl',
  cryptography: 'cryptography',
  paramiko: 'paramiko',
  fabric: 'fabric',
  ansible: 'ansible',
  docker: 'docker',
  kubernetes: 'kubernetes',
  e2b: 'e2b',
  e2b_code_interpreter: 'e2b-code-interpreter',
  deepgram: 'deepgram-sdk',
  elevenlabs: 'elevenlabs',
  replicate: 'replicate',
  huggingface_hub: 'huggingface-hub',
  datasets: 'datasets',
  tokenizers: 'tokenizers',
  sentencepiece: 'sentencepiece',
  safetensors: 'safetensors',
  sklearn_crfsuite: 'sklearn-crfsuite',
  umap: 'umap-learn',
  hdbscan: 'hdbscan',
  imblearn: 'imbalanced-learn',
  lightfm: 'lightfm',
  surprise: 'scikit-surprise',
  lime: 'lime',
  shap: 'shap',
  eli5: 'eli5',
  optuna: 'optuna',
  ray: 'ray',
  mlflow: 'mlflow',
  wandb: 'wandb',
  tensorboard: 'tensorboard',
  gradio: 'gradio',
  streamlit: 'streamlit',
  dash: 'dash',
  panel: 'panel',
  nicegui: 'nicegui',
  reflex: 'reflex',
  textual: 'textual',
  prompt_toolkit: 'prompt-toolkit',
  pyautogui: 'pyautogui',
  pynput: 'pynput',
  psutil: 'psutil',
  gpustat: 'gpustat',
  pynvml: 'pynvml',
  cpuinfo: 'py-cpuinfo',
  distro: 'distro',
  packaging: 'packaging',
  pytz: 'pytz',
  tzlocal: 'tzlocal',
  arrow: 'arrow',
  pendulum: 'pendulum',
  humanize: 'humanize',
  croniter: 'croniter',
  schedule: 'schedule',
  apscheduler: 'apscheduler',
  celery: 'celery',
  rq: 'rq',
  dramatiq: 'dramatiq',
  huey: 'huey',
  kafka: 'kafka-python',
  pika: 'pika',
  kombu: 'kombu',
  nats: 'nats-py',
  zmq: 'pyzmq',
  grpc: 'grpcio',
  graphql: 'graphql-core',
  graphene: 'graphene',
  strawberry: 'strawberry-graphql',
  ariadne: 'ariadne',
  socketio: 'python-socketio',
  engineio: 'python-engineio',
  gevent: 'gevent',
  eventlet: 'eventlet',
  trio: 'trio',
  anyio: 'anyio',
  tornado: 'tornado',
  aiofiles: 'aiofiles',
  aioredis: 'aioredis',
  aiobotocore: 'aiobotocore',
  cloudinary: 'cloudinary',
  minio: 'minio',
  google_cloud_storage: 'google-cloud-storage',
  google_cloud_bigquery: 'google-cloud-bigquery',
  snowflake: 'snowflake-connector-python',
  clickhouse_driver: 'clickhouse-driver',
  influxdb: 'influxdb',
  influxdb_client: 'influxdb-client',
  ldap3: 'ldap3',
  oauthlib: 'oauthlib',
  requests_oauthlib: 'requests-oauthlib',
  authlib: 'authlib',
  django: 'django',
  rest_framework: 'djangorestframework',
  corsheaders: 'django-cors-headers',
  channels: 'channels',
  allauth: 'django-allauth',
  debug_toolbar: 'django-debug-toolbar',
  environ: 'django-environ',
  whitenoise: 'whitenoise',
  gunicorn: 'gunicorn',
  waitress: 'waitress',
  hypercorn: 'hypercorn',
  daphne: 'daphne',
  cbor2: 'cbor2',
  cloudpickle: 'cloudpickle',
  joblib: 'joblib',
  dill: 'dill',
  jsonpickle: 'jsonpickle',
  marshmallow: 'marshmallow',
  cerberus: 'cerberus',
  voluptuous: 'voluptuous',
  cattrs: 'cattrs',
  boltons: 'boltons',
  toolz: 'toolz',
  more_itertools: 'more-itertools',
  sortedcontainers: 'sortedcontainers',
  pyrsistent: 'pyrsistent',
  frozendict: 'frozendict',
  cachetools: 'cachetools',
  diskcache: 'diskcache',
  tenacity: 'tenacity',
  backoff: 'backoff',
  ratelimit: 'ratelimit',
  limits: 'limits',
  slowapi: 'slowapi',
  flask_limiter: 'flask-limiter',
  django_ratelimit: 'django-ratelimit',
  flower: 'flower',
  supervisor: 'supervisor',
  honcho: 'honcho',
  dynaconf: 'dynaconf',
  hydra: 'hydra-core',
  omegaconf: 'omegaconf',
  configargparse: 'configargparse',
  coloredlogs: 'coloredlogs',
  colorlog: 'colorlog',
  termcolor: 'termcolor',
  prettytable: 'prettytable',
  urwid: 'urwid',
  questionary: 'questionary',
  inquirer: 'inquirer',
  pyfiglet: 'pyfiglet',
  emoji: 'emoji',
  babel: 'babel',
  langdetect: 'langdetect',
  langchain: 'langchain',
  langchain_community: 'langchain-community',
  langchain_core: 'langchain-core',
  langgraph: 'langgraph',
  llama_index: 'llama-index',
  chromadb: 'chromadb',
  pinecone: 'pinecone-client',
  weaviate: 'weaviate-client',
  qdrant_client: 'qdrant-client',
  faiss: 'faiss-cpu',
  annoy: 'annoy',
  tiktoken: 'tiktoken',
  sentence_transformers: 'sentence-transformers',
  cohere: 'cohere',
  mistralai: 'mistralai',
  groq: 'groq',
  ollama: 'ollama',
  litellm: 'litellm',
  dspy: 'dspy-ai',
  outlines: 'outlines',
  pyaudio: 'pyaudio',
  sounddevice: 'sounddevice',
  pysrt: 'pysrt',
  srt: 'srt',
  ffmpeg: 'ffmpeg-python',
  av: 'av',
  decord: 'decord',
  pyttsx3: 'pyttsx3',
  gtts: 'gtts',
  speech_recognition: 'speechrecognition',
  webrtcvad: 'webrtcvad',
  vosk: 'vosk',
  whisper: 'openai-whisper',
  faster_whisper: 'faster-whisper',
  PyQt5: 'pyqt5',
  PyQt6: 'pyqt6',
  PySide2: 'pyside2',
  PySide6: 'pyside6',
  kivy: 'kivy',
  flet: 'flet',
  toga: 'toga',
  eel: 'eel',
  webview: 'pywebview',
  pyinstaller: 'pyinstaller',
  cx_Freeze: 'cx-freeze',
  nuitka: 'nuitka',
  cython: 'cython',
  cffi: 'cffi',
  pybind11: 'pybind11',
  twine: 'twine',
  flit: 'flit',
  hatchling: 'hatchling',
  pdm: 'pdm',
  pipenv: 'pipenv',
  pipx: 'pipx',
  nox: 'nox',
  tox: 'tox',
  pre_commit: 'pre-commit',
  black: 'black',
  isort: 'isort',
  flake8: 'flake8',
  pylint: 'pylint',
  mypy: 'mypy',
  pyright: 'pyright',
  ruff: 'ruff',
  bandit: 'bandit',
  safety: 'safety',
  autopep8: 'autopep8',
  yapf: 'yapf',
  pycodestyle: 'pycodestyle',
  pydocstyle: 'pydocstyle',
  pyflakes: 'pyflakes',
  radon: 'radon',
  xenon: 'xenon',
  vulture: 'vulture',
  prospector: 'prospector',
  pyre: 'pyre-check',
  requests_mock: 'requests-mock',
  pytest_asyncio: 'pytest-asyncio',
  pytest_cov: 'pytest-cov',
  pytest_mock: 'pytest-mock',
  pytest_django: 'pytest-django',
  pytest_xdist: 'pytest-xdist',
  pytest_timeout: 'pytest-timeout',
  pytest_html: 'pytest-html',
  pytest_bdd: 'pytest-bdd',
  pytest_benchmark: 'pytest-benchmark',
  vcr: 'vcrpy',
  betamax: 'betamax',
  seleniumbase: 'seleniumbase',
  webdriver_manager: 'webdriver-manager',
  pyppeteer: 'pyppeteer',
  htmlmin: 'htmlmin',
  cssutils: 'cssutils',
  tinycss2: 'tinycss2',
  premailer: 'premailer',
  weasyprint: 'weasyprint',
  pdfkit: 'pdfkit',
  imgkit: 'imgkit',
  camelot: 'camelot-py',
  tabula: 'tabula-py',
  docxtpl: 'docxtpl',
  odf: 'odfpy',
  pyarrow: 'pyarrow',
  fastparquet: 'fastparquet',
  h5py: 'h5py',
  tables: 'tables',
  zarr: 'zarr',
  netCDF4: 'netcdf4',
  obspy: 'obspy',
  astropy: 'astropy',
  skyfield: 'skyfield',
  pint: 'pint',
  uncertainties: 'uncertainties',
  mpmath: 'mpmath',
  gmpy2: 'gmpy2',
  z3: 'z3-solver',
  pysat: 'python-sat',
  cvxpy: 'cvxpy',
  pulp: 'pulp',
  ortools: 'ortools',
  pydot: 'pydot',
  graphviz: 'graphviz',
  plotnine: 'plotnine',
  mplfinance: 'mplfinance',
  wordcloud: 'wordcloud',
  squarify: 'squarify',
  adjustText: 'adjusttext',
  dash_bootstrap_components: 'dash-bootstrap-components',
  streamlit_option_menu: 'streamlit-option-menu',
  streamlit_extras: 'streamlit-extras',
  gradio_client: 'gradio-client',
  chainlit: 'chainlit',
  solara: 'solara',
  taipy: 'taipy',
  shiny: 'shiny',
  fasthtml: 'python-fasthtml',
  flask_assets: 'flask-assets',
  flask_babel: 'flask-babel',
  dash_extensions: 'dash-extensions',
  starlette_exporter: 'starlette-exporter',
  fastapi_pagination: 'fastapi-pagination',
  fastapi_users: 'fastapi-users',
  fastapi_cache: 'fastapi-cache2',
  fastapi_limiter: 'fastapi-limiter',
  fastapi_mail: 'fastapi-mail',
  tortoise: 'tortoise-orm',
  databases: 'databases',
  peewee: 'peewee',
  odmantic: 'odmantic',
  beanie: 'beanie',
  mongoengine: 'mongoengine',
  elasticsearch: 'elasticsearch',
  opensearchpy: 'opensearch-py',
  meilisearch: 'meilisearch',
  algoliasearch: 'algoliasearch',
  typesense: 'typesense',
  cassandra: 'cassandra-driver',
  neo4j: 'neo4j',
  gremlinpython: 'gremlinpython',
  py2neo: 'py2neo',
  couchbase: 'couchbase',
  arango: 'python-arango',
  rethinkdb: 'rethinkdb',
  faust: 'faust-streaming',
  prefect: 'prefect',
  dagster: 'dagster',
  airflow: 'apache-airflow',
  luigi: 'luigi',
  dbt: 'dbt-core',
  great_expectations: 'great-expectations',
  pandera: 'pandera',
  pydantic_extra_types: 'pydantic-extra-types',
  ml_collections: 'ml-collections',
  absl: 'absl-py',
  gin: 'gin-config',
  sacred: 'sacred',
  hyperopt: 'hyperopt',
  vllm: 'vllm',
  timm: 'timm',
  ultralytics: 'ultralytics',
  albumentations: 'albumentations',
  kornia: 'kornia',
  torchmetrics: 'torchmetrics',
  pytorch_lightning: 'pytorch-lightning',
  lightning: 'lightning',
  fastai: 'fastai',
  catalyst: 'catalyst',
  ignite: 'pytorch-ignite',
  deepspeed: 'deepspeed',
  peft: 'peft',
  accelerate: 'accelerate',
  bitsandbytes: 'bitsandbytes',
  trl: 'trl',
  diffusers: 'diffusers',
  controlnet_aux: 'controlnet-aux',
  open_clip: 'open-clip-torch',
  facenet_pytorch: 'facenet-pytorch',
  insightface: 'insightface',
  deepface: 'deepface',
  face_recognition: 'face-recognition',
  dlib: 'dlib',
  pytesseract: 'pytesseract',
  easyocr: 'easyocr',
  paddleocr: 'paddleocr',
  doctr: 'python-doctr',
  keras_ocr: 'keras-ocr',
  layoutparser: 'layoutparser',
  pdf2image: 'pdf2image',
  pikepdf: 'pikepdf',
  fpdf: 'fpdf2',
  fpdf2: 'fpdf2',
  svglib: 'svglib',
  cairosvg: 'cairosvg',
  wand: 'wand',
  imagehash: 'imagehash',
  mahotas: 'mahotas',
  SimpleITK: 'simpleitk',
  nibabel: 'nibabel',
  pydicom: 'pydicom',
  openslide: 'openslide-python',
  tifffile: 'tifffile',
  Bio: 'biopython',
  rdkit: 'rdkit',
  ase: 'ase',
  pymatgen: 'pymatgen',
  MDAnalysis: 'mdanalysis',
  mdtraj: 'mdtraj',
  nilearn: 'nilearn',
  mne: 'mne',
  neurokit2: 'neurokit2',
  heartpy: 'heartpy',
  wfdb: 'wfdb',
  pyedflib: 'pyedflib',
  geojson: 'geojson',
  cartopy: 'cartopy',
  contextily: 'contextily',
  osmnx: 'osmnx',
  reverse_geocoder: 'reverse-geocoder',
  timezonefinder: 'timezonefinder',
  pytrends: 'pytrends',
  yfinance: 'yfinance',
  fredapi: 'fredapi',
  quandl: 'quandl',
  ccxt: 'ccxt',
  web3: 'web3',
  eth_account: 'eth-account',
  solana: 'solana',
  bitcoinlib: 'bitcoinlib',
  binance: 'python-binance',
  ib_insync: 'ib-insync',
  backtrader: 'backtrader',
  quantstats: 'quantstats',
  finta: 'finta',
  ta: 'ta',
  arch: 'arch',
  pymc: 'pymc',
  emcee: 'emcee',
  pingouin: 'pingouin',
  lifelines: 'lifelines',
  prophet: 'prophet',
  pmdarima: 'pmdarima',
  neuralprophet: 'neuralprophet',
  statsforecast: 'statsforecast',
  sktime: 'sktime',
  tsfresh: 'tsfresh',
  tslearn: 'tslearn',
  ruptures: 'ruptures',
  pywt: 'pywavelets',
  essentia: 'essentia',
  madmom: 'madmom',
  aubio: 'aubio',
  rtmidi: 'python-rtmidi',
  mido: 'mido',
  pretty_midi: 'pretty-midi',
  music21: 'music21',
  mingus: 'mingus',
  abjad: 'abjad',
  pyfluidsynth: 'pyfluidsynth',
  pyo: 'pyo',
  supriya: 'supriya',
  pytube: 'pytube',
  yt_dlp: 'yt-dlp',
  scikit_video: 'scikit-video',
  pims: 'pims',
  ffmpy: 'ffmpy',
  streamlink: 'streamlink',
  vidgear: 'vidgear',
  roboflow: 'roboflow',
  kaggle: 'kaggle',
  opendatasets: 'opendatasets',
  ucimlrepo: 'ucimlrepo',
  mlxtend: 'mlxtend',
  category_encoders: 'category-encoders',
  feature_engine: 'feature-engine',
  featuretools: 'featuretools',
  sweetviz: 'sweetviz',
  ydata_profiling: 'ydata-profiling',
  dtale: 'dtale',
  great_tables: 'great-tables',
  pygwalker: 'pygwalker',
  holoviews: 'holoviews',
  hvplot: 'hvplot',
  datashader: 'datashader',
  geoviews: 'geoviews',
  pydeck: 'pydeck',
  keplergl: 'keplergl',
  pyecharts: 'pyecharts',
  kaleido: 'kaleido',
  bqplot: 'bqplot',
  ipyleaflet: 'ipyleaflet',
  ipywidgets: 'ipywidgets',
  ipython: 'ipython',
  IPython: 'ipython',
  jupyter: 'jupyter',
  notebook: 'notebook',
  nbformat: 'nbformat',
  nbconvert: 'nbconvert',
  papermill: 'papermill',
  nbclient: 'nbclient',
  jupytext: 'jupytext',
  voila: 'voila',
  pyvirtualdisplay: 'pyvirtualdisplay',
  xvfbwrapper: 'xvfbwrapper',
  vtk: 'vtk',
  pyvista: 'pyvista',
  open3d: 'open3d',
  trimesh: 'trimesh',
  meshio: 'meshio',
  pyrender: 'pyrender',
  moderngl: 'moderngl',
  glfw: 'glfw',
  pyglet: 'pyglet',
  arcade: 'arcade',
  pymunk: 'pymunk',
  box2d: 'box2d-py',
  ursina: 'ursina',
  panda3d: 'panda3d',
  vispy: 'vispy',
  pyqtgraph: 'pyqtgraph',
  superqt: 'superqt',
  qdarkstyle: 'qdarkstyle',
  qtpy: 'qtpy',
  magicgui: 'magicgui',
  napari: 'napari',
  skan: 'skan',
  cellpose: 'cellpose',
  stardist: 'stardist',
  deepcell: 'deepcell',
  monai: 'monai',
  itk: 'itk',
  mpi4py: 'mpi4py',
  petsc4py: 'petsc4py',
  slepc4py: 'slepc4py',
  fipy: 'fipy',
  cantera: 'cantera',
  CoolProp: 'coolprop',
  thermo: 'thermo',
  chemicals: 'chemicals',
  periodictable: 'periodictable',
  mendeleev: 'mendeleev',
  pubchempy: 'pubchempy',
  pybel: 'pybel',
  openmm: 'openmm',
  pyscf: 'pyscf',
  psi4: 'psi4',
  qiskit: 'qiskit',
  cirq: 'cirq',
  pennylane: 'pennylane',
  qutip: 'qutip',
  braket: 'amazon-braket-sdk',
  dimod: 'dimod',
  neal: 'dwave-neal',
  pysmt: 'pysmt',
  antlr4: 'antlr4-python3-runtime',
  lark: 'lark',
  ply: 'ply',
  parsimonious: 'parsimonious',
  tatsu: 'tatsu',
  textx: 'textx',
  astroid: 'astroid',
  tree_sitter: 'tree-sitter',
  libcst: 'libcst',
  parso: 'parso',
  jedi: 'jedi',
  rope: 'rope',
  bowler: 'bowler',
  fissix: 'fissix',
  uncompyle6: 'uncompyle6',
  xdis: 'xdis',
  bytecode: 'bytecode',
  pyro: 'pyro-ppl',
  numpyro: 'numpyro',
  blackjax: 'blackjax',
  pystan: 'pystan',
  cmdstanpy: 'cmdstanpy',
  arviz: 'arviz',
  bambi: 'bambi',
  causalimpact: 'causalimpact',
  dowhy: 'dowhy',
  econml: 'econml',
  causalinference: 'causalinference',
  linearmodels: 'linearmodels',
  imgaug: 'imgaug',
  nlpaug: 'nlpaug',
  googletrans: 'googletrans',
  translators: 'translators',
  deep_translator: 'deep-translator',
  stanza: 'stanza',
  flair: 'flair',
  allennlp: 'allennlp',
  fasttext: 'fasttext',
  bertopic: 'bertopic',
  top2vec: 'top2vec',
  sacremoses: 'sacremoses',
  pycld2: 'pycld2',
  pycld3: 'pycld3',
  textstat: 'textstat',
  sumy: 'sumy',
  newspaper: 'newspaper3k',
  goose3: 'goose3',
  trafilatura: 'trafilatura',
  justext: 'justext',
  boilerpy3: 'boilerpy3',
  html2text: 'html2text',
  mistune: 'mistune',
  markdown2: 'markdown2',
  markdown_it: 'markdown-it-py',
  mdit_py_plugins: 'mdit-py-plugins',
};

const MODULE_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IMPORT_LINE_REGEX =
  /^\s*(?:import\s+([A-Za-z_][A-Za-z0-9_.]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?)*)|from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b)/;
const DYNAMIC_IMPORT_REGEX = /\bimport_module\(\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"]\s*\)/g;
const REQUIRE_REGEX = /\b__import__\(\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"]\s*\)/g;

export interface PythonImportScanResult {
  modules: string[];
  packages: string[];
  directories: string[];
}

export function normalizePythonModuleName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const root = trimmed.split('.')[0] ?? '';
  if (!MODULE_NAME_REGEX.test(root)) return '';
  return root;
}

export function mapPythonModuleToPackage(moduleName: string): string {
  const root = normalizePythonModuleName(moduleName);
  if (!root) return '';
  if (PYTHON_STDLIB.has(root)) return '';
  const mapped = PYTHON_IMPORT_TO_DISTRIBUTION[root];
  if (mapped) return mapped;
  return root.toLowerCase().replace(/_/g, '-');
}

export function extractPythonImportsFromSource(source: string): string[] {
  const found = new Set<string>();
  const lines = source.split(/\r?\n/);
  let inTripleSingle = false;
  let inTripleDouble = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!inTripleSingle && !inTripleDouble) {
      if (trimmed.startsWith('#')) continue;
      const match = line.match(IMPORT_LINE_REGEX);
      if (match) {
        const fromModule = match[2];
        if (fromModule) {
          const normalized = normalizePythonModuleName(fromModule);
          if (normalized) found.add(normalized);
        } else if (match[1]) {
          const segments = match[1].split(',');
          for (const segment of segments) {
            const namePart = segment.trim().split(/\s+as\s+/)[0] ?? '';
            const normalized = normalizePythonModuleName(namePart);
            if (normalized) found.add(normalized);
          }
        }
      }
    }
    let cursor = 0;
    while (cursor < line.length) {
      if (inTripleDouble) {
        const closeIdx = line.indexOf('"""', cursor);
        if (closeIdx === -1) break;
        inTripleDouble = false;
        cursor = closeIdx + 3;
      } else if (inTripleSingle) {
        const closeIdx = line.indexOf("'''", cursor);
        if (closeIdx === -1) break;
        inTripleSingle = false;
        cursor = closeIdx + 3;
      } else {
        const nextDouble = line.indexOf('"""', cursor);
        const nextSingle = line.indexOf("'''", cursor);
        if (nextDouble === -1 && nextSingle === -1) break;
        if (nextDouble !== -1 && (nextSingle === -1 || nextDouble < nextSingle)) {
          inTripleDouble = true;
          cursor = nextDouble + 3;
        } else {
          inTripleSingle = true;
          cursor = nextSingle + 3;
        }
      }
    }
  }
  for (const regex of [DYNAMIC_IMPORT_REGEX, REQUIRE_REGEX]) {
    regex.lastIndex = 0;
    let match = regex.exec(source);
    while (match) {
      const normalized = normalizePythonModuleName(match[1] ?? '');
      if (normalized) found.add(normalized);
      match = regex.exec(source);
    }
  }
  return Array.from(found);
}

export function scanWorkspacePythonImports(
  files: Record<string, WorkspaceFile>,
): PythonImportScanResult {
  const modules = new Set<string>();
  const directories = new Set<string>();
  const localModuleNames = new Set<string>();

  for (const fileName of Object.keys(files)) {
    const normalizedPath = fileName.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalizedPath.split('/').filter(Boolean);
    if (segments.length > 1) {
      directories.add(segments.slice(0, -1).join('/'));
      localModuleNames.add(segments[0] ?? '');
    }
    const base = segments[segments.length - 1] ?? '';
    if (base.toLowerCase().endsWith('.py')) {
      localModuleNames.add(base.slice(0, -3));
    }
  }

  for (const file of Object.values(files)) {
    const fileName = file.name.replace(/\\/g, '/');
    if (!fileName.toLowerCase().endsWith('.py')) continue;
    for (const moduleName of extractPythonImportsFromSource(file.content)) {
      if (localModuleNames.has(moduleName)) continue;
      if (PYTHON_STDLIB.has(moduleName)) continue;
      modules.add(moduleName);
    }
  }

  const packages = new Set<string>();
  for (const moduleName of modules) {
    const pkg = mapPythonModuleToPackage(moduleName);
    if (pkg) packages.add(pkg);
  }

  return {
    modules: Array.from(modules).sort(),
    packages: Array.from(packages).sort(),
    directories: Array.from(directories).sort(),
  };
}

export function chunkPackageList(packages: string[], chunkSize = 20): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < packages.length; i += chunkSize) {
    chunks.push(packages.slice(i, i + chunkSize));
  }
  return chunks;
}

export interface AutoInstallResult {
  installedPackages: string[];
  skippedPackages: string[];
  outputs: string[];
  failedPackages: string[];
  directories: string[];
}

const WORKSPACE_ROOT_PATH = '/home/user/workspace';
const PACKAGE_MARKER_FILE = '/home/user/workspace/.workspace-installed-packages';

export async function ensureWorkspaceDirectories(
  workspaceId: string,
  directories: string[],
): Promise<string[]> {
  const created: string[] = [];
  for (const dir of directories) {
    const cleaned = dir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!cleaned || cleaned.includes('..')) continue;
    const safe = cleaned.replace(/[^A-Za-z0-9._/-]/g, '');
    if (!safe) continue;
    const target = `${WORKSPACE_ROOT_PATH}/${safe}`;
    const res = await runWorkspaceCommandRemote(
      workspaceId,
      `mkdir -p -- ${JSON.stringify(target)}`,
    ).catch(() => null);
    if (res && res.exit_code === 0) created.push(target);
  }
  return created;
}

export async function autoInstallWorkspaceImports(
  workspaceId: string,
  files: Record<string, WorkspaceFile>,
): Promise<AutoInstallResult> {
  const scan = scanWorkspacePythonImports(files);
  const result: AutoInstallResult = {
    installedPackages: [],
    skippedPackages: [],
    outputs: [],
    failedPackages: [],
    directories: [],
  };

  result.directories = await ensureWorkspaceDirectories(workspaceId, scan.directories);
  await runWorkspaceCommandRemote(
    workspaceId,
    `mkdir -p -- ${WORKSPACE_ROOT_PATH}`,
  ).catch(() => undefined);

  if (scan.packages.length === 0) return result;

  const ignoreRes = await runWorkspaceCommandRemote(
    workspaceId,
    `cd ${WORKSPACE_ROOT_PATH} && touch .gitignore && (grep -qxF ".workspace-installed-packages" .gitignore || printf '\\n.workspace-installed-packages\\n' >> .gitignore)`,
  ).catch(() => null);
  if (ignoreRes && ignoreRes.exit_code !== 0) {
    await runWorkspaceCommandRemote(
      workspaceId,
      `cd ${WORKSPACE_ROOT_PATH} && printf '.workspace-installed-packages\\n' >> .gitignore`,
    ).catch(() => undefined);
  }

  const markerRead = await runWorkspaceCommandRemote(
    workspaceId,
    `cat ${PACKAGE_MARKER_FILE} 2>/dev/null || true`,
  ).catch(() => ({ stdout: '', stderr: '', exit_code: 1 }));
  const alreadyInstalled = new Set(
    markerRead.stdout
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter(Boolean),
  );

  const pending: string[] = [];
  for (const pkg of scan.packages) {
    if (alreadyInstalled.has(pkg.toLowerCase())) {
      result.skippedPackages.push(pkg);
    } else {
      pending.push(pkg);
    }
  }

  if (pending.length === 0) return result;

  const batches = chunkPackageList(pending, 20);
  for (const batch of batches) {
    let batchOk = false;
    try {
      const res = await installWorkspacePackages(workspaceId, 'pip', batch);
      const output = `${res.stdout}\n${res.stderr}`.trim();
      if (output) result.outputs.push(output.slice(-4000));
      if (res.exit_code === 0) {
        result.installedPackages.push(...batch);
        batchOk = true;
      }
    } catch {
      batchOk = false;
    }
    if (batchOk) continue;
    try {
      const uvRes = await installWorkspacePackages(workspaceId, 'uv', batch);
      const uvOutput = `${uvRes.stdout}\n${uvRes.stderr}`.trim();
      if (uvOutput) result.outputs.push(uvOutput.slice(-4000));
      if (uvRes.exit_code === 0) {
        result.installedPackages.push(...batch);
        continue;
      }
    } catch {
      result.failedPackages.push(...[]);
    }
    for (const pkg of batch) {
      let installed = false;
      for (const manager of ['pip', 'uv'] as const) {
        const single = await installWorkspacePackages(workspaceId, manager, [pkg]).catch(
          () => null,
        );
        if (single && single.exit_code === 0) {
          installed = true;
          break;
        }
      }
      if (installed) {
        result.installedPackages.push(pkg);
      } else {
        result.failedPackages.push(pkg);
      }
    }
  }

  if (result.installedPackages.length > 0) {
    const record = Array.from(
      new Set([
        ...alreadyInstalled,
        ...result.installedPackages.map((pkg) => pkg.toLowerCase()),
      ]),
    ).sort();
    const lines = record.map((pkg) => `${pkg}\\n`).join('');
    await runWorkspaceCommandRemote(
      workspaceId,
      `printf '${lines}' > ${PACKAGE_MARKER_FILE}`,
    ).catch(() => undefined);
  }

  return result;
}

export function isMainPythonFile(name: string): boolean {
  return name.replace(/^\/+/, '') === 'main.py';
}
